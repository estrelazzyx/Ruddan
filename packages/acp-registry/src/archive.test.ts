import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { extractArchive, type ExtractLimits, type ExtractResult } from './archive.ts';
import { RegistryError } from './errors.ts';
import { gzip, longNameEntry, pax, tar, type TarEntryInput } from './test-support.ts';

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-acp-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 把压缩包写进临时目录，解到它下面的 out/。返回这个目录，好检查有没有东西跑到 out/ 外面。 */
async function stage(t: TestContext, archive: Buffer): Promise<{ dir: string; dest: string }> {
  const dir = scratch(t);
  writeFileSync(join(dir, 'archive'), archive);
  const dest = join(dir, 'out');
  mkdirSync(dest);
  return { dir, dest };
}

async function extract(t: TestContext, archive: Buffer, limits?: ExtractLimits): Promise<{ dir: string; result: ExtractResult }> {
  const { dir, dest } = await stage(t, archive);
  return { dir, result: await extractArchive(join(dir, 'archive'), dest, limits) };
}

async function rejected(t: TestContext, archive: Buffer, reason: string, pattern: RegExp, limits?: ExtractLimits): Promise<{ dir: string }> {
  const { dir, dest } = await stage(t, archive);
  const error: unknown = await extractArchive(join(dir, 'archive'), dest, limits).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  assert.ok(error instanceof RegistryError, `应当抛 RegistryError，实际是 ${String(error)}`);
  assert.equal(error.reason, reason, error.message);
  assert.match(error.message, pattern);
  return { dir };
}

/** 目录下所有文件，相对路径，排好序。 */
const filesInside = (dir: string): string[] => {
  const walk = (current: string): string[] =>
    readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
      const path = join(current, entry.name);
      return entry.isDirectory() ? walk(path) : [relative(dir, path)];
    });
  return walk(dir).sort();
};

describe('解压：只解出普通文件与目录（FR-PRV-15）', () => {
  it('tar.gz 里的普通文件与目录都解出来；权限只留“可执行与否”，清单带每个文件的 SHA-256', async (t) => {
    const archive = gzip(
      tar([
        { name: 'bin', type: '5', mode: 0o755 },
        { name: 'bin/tool', data: '#!/bin/sh\necho hi\n', mode: 0o4755 },
        { name: 'README.md', data: 'read me', mode: 0o664 },
        { name: 'lib', type: '5', mode: 0o700 },
        { name: 'lib/data.bin', data: Buffer.from([0, 1, 2, 255]), mode: 0o600 },
      ]),
    );
    const { dir, result } = await extract(t, archive);
    assert.deepEqual(
      result.files.map((file) => [file.path, file.size, file.executable]),
      [
        ['bin/tool', 18, true],
        ['README.md', 7, false],
        ['lib/data.bin', 4, false],
      ],
    );
    assert.equal(result.totalBytes, 29);
    assert.equal(result.files[0]?.sha256, sha('#!/bin/sh\necho hi\n'));
    assert.equal(result.files[2]?.sha256, sha(Buffer.from([0, 1, 2, 255])));
    assert.equal(statSync(join(dir, 'out', 'bin', 'tool')).mode & 0o7777, 0o755, 'setuid 位不保留');
    assert.equal(statSync(join(dir, 'out', 'README.md')).mode & 0o7777, 0o644, '不照搬压缩包里的 664');
    assert.equal(statSync(join(dir, 'out', 'lib')).isDirectory(), true);
    assert.equal(readFileSync(join(dir, 'out', 'lib', 'data.bin')).equals(Buffer.from([0, 1, 2, 255])), true);
    assert.deepEqual(filesInside(dir), ['archive', 'out/README.md', 'out/bin/tool', 'out/lib/data.bin']);
  });

  it('不压缩的 tar 也认；没有目录条目的文件会自己建目录', async (t) => {
    const { result } = await extract(t, tar([{ name: 'a/b/c.txt', data: 'deep' }]));
    assert.deepEqual(result.files.map((file) => file.path), ['a/b/c.txt']);
  });

  it('GNU 的长文件名与 pax 的 path、size 记录都认；pax 的全局头只当说明，不改变后面的条目', async (t) => {
    const longName = `lib/${'very-long-directory-name-'.repeat(8)}/payload.txt`;
    const archive = tar([
      { name: 'PaxHeaders/globals', type: 'g', data: pax({ path: 'should-not-apply/anywhere' }) },
      longNameEntry(longName),
      { name: 'short-name-placeholder', data: 'long name content' },
      { name: 'PaxHeaders/overridden', type: 'x', data: pax({ path: 'renamed/to-this.txt', size: '3', mtime: '1700000000.5' }) },
      { name: 'original-name.txt', data: 'five!' },
      { name: 'after.txt', data: 'after' },
    ]);
    const { dir, result } = await extract(t, archive);
    assert.deepEqual(result.files.map((file) => [file.path, file.size]), [
      [longName, 17],
      ['renamed/to-this.txt', 3],
      ['after.txt', 5],
    ]);
    assert.equal(readFileSync(join(dir, 'out', longName), 'utf8'), 'long name content');
    assert.equal(readFileSync(join(dir, 'out', 'renamed', 'to-this.txt'), 'utf8'), 'fiv');
    assert.equal(result.files[1]?.sha256, sha('fiv'));
    assert.equal(readFileSync(join(dir, 'out', 'after.txt'), 'utf8'), 'after', 'pax 记录只对紧跟的那一条有效');
  });

  it('ustar 的 prefix 字段也认', async (t) => {
    const { result } = await extract(t, tar([{ name: 'file.txt', prefix: 'some/dir', data: 'x' }]));
    assert.deepEqual(result.files.map((file) => file.path), ['some/dir/file.txt']);
  });
});

describe('解压：不安全的压缩包整包拒绝', () => {
  const cases: [string, TarEntryInput[], RegExp][] = [
    ['符号链接', [{ name: 'bin/tool', type: '2', linkname: '/etc/passwd', mode: 0o755 }], /类型 "2"/],
    ['硬链接', [{ name: 'data', type: '1', linkname: 'bin/tool' }], /类型 "1"/],
    ['字符设备', [{ name: 'dev/zero', type: '3' }], /类型 "3"/],
    ['命名管道', [{ name: 'pipe', type: '6' }], /类型 "6"/],
    ['不认识的类型', [{ name: 'weird', type: 'Z', data: 'x' }], /类型 "Z"/],
    ['绝对路径', [{ name: '/etc/passwd', data: 'pwned' }], /绝对路径/],
    ['往上走', [{ name: '../../../escape', data: 'pwned' }], /往上走/],
    ['藏在中途往上走', [{ name: 'a/../../b', data: 'pwned' }], /往上走/],
    ['反斜杠', [{ name: 'a\\..\\b', data: 'x' }], /条目名不合法/],
    ['盘符', [{ name: 'C:boot.ini', data: 'x' }], /盘符/],
    ['同一个路径出现两次', [{ name: 'same', data: 'first' }, { name: './same', data: 'second' }], /出现了两次/],
    ['文件占了目录的位置', [{ name: 'dir', data: 'file' }, { name: 'dir/child', data: 'x' }], /占了目录的位置/],
    ['目录的位置上已经是文件', [{ name: 'x', data: 'file' }, { name: 'x', type: '5' }], /占了目录的位置/],
  ];

  for (const [name, entries, pattern] of cases) {
    it(`${name}：unsafe_entry，在它之前解出的文件都在 out/ 里，没有东西跑到外面`, async (t) => {
      const { dir } = await rejected(t, gzip(tar([{ name: 'good.txt', data: 'good' }, ...entries])), 'unsafe_entry', pattern);
      // 在坏条目之前解出的文件可以留在 out/ 里（调用方会删掉整个临时目录）；要紧的是没有任何东西落到 out/ 外面。
      assert.deepEqual(
        filesInside(dir).filter((path) => !path.startsWith('out/')),
        ['archive'],
      );
      assert.equal(existsSync(join(dir, 'out', 'good.txt')), true);
    });
  }
});

describe('解压：压缩包本身有问题', () => {
  it('不是 tar 或 tar.gz、是 zip、头部的校验和对不上、文件只写了一半、里面没有文件', async (t) => {
    const valid = tar([{ name: 'tool', data: 'abc', mode: 0o755 }]);
    const corrupted = Buffer.from(valid);
    corrupted[0] = (corrupted[0] ?? 0) ^ 0x01;
    const cases: [string, Buffer, string, RegExp][] = [
      ['随机内容', Buffer.from('this is definitely not an archive at all, just some plain text bytes here', 'latin1'), 'unsupported_archive', /不是 tar 或 tar\.gz/],
      ['zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 'unsupported_archive', /不支持 zip/],
      ['gzip 里包的不是 tar', gzip(Buffer.from('hello hello hello')), 'corrupt_archive', /一个文件都没有/],
      ['头部的校验和不对', gzip(corrupted), 'corrupt_archive', /校验和对不上/],
      ['文件只写了一半', valid.subarray(0, 514), 'corrupt_archive', /只写了一半/],
      ['只有目录', gzip(tar([{ name: 'only-dir', type: '5' }])), 'corrupt_archive', /一个文件都没有/],
    ];
    for (const [name, archive, reason, pattern] of cases) {
      await rejected(t, archive, reason, pattern).catch((error: unknown) => {
        throw new Error(`${name}：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });

  it('有条数、单个文件、总大小的上限', async (t) => {
    const three = gzip(tar([{ name: 'a', data: '11' }, { name: 'b', data: '222' }, { name: 'c', data: '3333' }]));
    await rejected(t, three, 'too_large', /条目超过 2 个/, { maxEntries: 2, maxFileBytes: 10, maxTotalBytes: 100 });
    await rejected(t, three, 'too_large', /“c”超过 3 字节/, { maxEntries: 10, maxFileBytes: 3, maxTotalBytes: 100 });
    await rejected(t, three, 'too_large', /内容超过 5 字节/, { maxEntries: 10, maxFileBytes: 10, maxTotalBytes: 5 });
  });
});
