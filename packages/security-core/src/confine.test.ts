import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  ConfineError,
  createReadScope,
  isInside,
  openInsideRoot,
  resolveInside,
  writeFileInside,
} from './confine.ts';

const { O_WRONLY, O_CREAT } = constants;

/** 建一个夹具：base/{root,outside}，root 里预置 sub/dir/keep.txt。 */
function fixture(t: TestContext) {
  // tmpdir() 在 macOS 上经过系统级符号链接（/var → /private/var），夹具故意不取真实路径。
  const base = mkdtempSync(join(tmpdir(), 'marina-confine-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'sub', 'dir'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'sub', 'dir', 'keep.txt'), 'keep');
  return {
    base,
    root,
    outside,
    realRoot: resolveInside(root, '.'),
    realOutside: resolveInside(outside, '.'),
  };
}

/** ConfineError 返回错误码；其他异常返回 other，没抛返回 none。 */
function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof ConfineError ? error.code : 'other';
  }
}

test('FR-SEC-04 相对与绝对写法得到同一个真实路径，根本身也算在内', (t) => {
  const { root, realRoot } = fixture(t);
  assert.equal(resolveInside(root, 'a.txt'), join(realRoot, 'a.txt'));
  assert.equal(resolveInside(root, './a.txt/'), join(realRoot, 'a.txt'));
  assert.equal(resolveInside(root, join(root, 'a.txt')), join(realRoot, 'a.txt'));
  assert.equal(resolveInside(root, '.'), realRoot);
});

test('FR-SEC-04 经过系统级符号链接的根不会被判成越界', (t) => {
  const { base, root, realRoot } = fixture(t);
  const linked = join(base, 'linked-root');
  symlinkSync(realRoot, linked, 'dir');
  assert.equal(resolveInside(linked, 'sub/dir/keep.txt'), join(realRoot, 'sub', 'dir', 'keep.txt'));
  // 目标写成经过链接的绝对路径，或根写成真实路径，结果都一样。
  assert.equal(
    resolveInside(linked, join(linked, 'sub', 'dir', 'keep.txt')),
    join(realRoot, 'sub', 'dir', 'keep.txt'),
  );
  assert.equal(resolveInside(linked, join(realRoot, 'a.txt')), join(realRoot, 'a.txt'));
  assert.equal(writeFileInside(linked, 'a.txt', 'x'), join(realRoot, 'a.txt'));
});

test('FR-SEC-04 大小写不同的根与目标仍然落在根内', (t) => {
  const { base, realRoot } = fixture(t);
  const upper = `${base.slice(0, -4)}ROOT`;
  // 区分大小写的文件系统上这条路径不存在，没有可测的东西。
  if (!existsSync(upper)) return;
  assert.equal(resolveInside(upper, 'SUB/DIR/keep.txt'), join(realRoot, 'sub', 'dir', 'keep.txt'));
});

test('FR-SEC-04 isInside 对自身、子路径、相似前缀与父目录的判断', () => {
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b/c/d'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
  assert.equal(isInside('/a/b', '/a'), false);
  // 以 .. 开头的文件名不是父目录。
  assert.equal(isInside('/a/b', '/a/b/..c'), true);
});

test('FR-SEC-04 .. 穿越被拒', (t) => {
  const { root } = fixture(t);
  assert.equal(outcome(() => resolveInside(root, '../outside/x')), 'E_ESCAPE_ROOT');
  assert.equal(outcome(() => resolveInside(root, 'sub/../../outside/x')), 'E_ESCAPE_ROOT');
  assert.equal(outcome(() => resolveInside(root, join(root, '..', 'outside', 'x'))), 'E_ESCAPE_ROOT');
});

test('FR-SEC-04 指向根外的符号链接被拒，也写不出去', (t) => {
  const { root, outside } = fixture(t);
  symlinkSync(outside, join(root, 'out'), 'dir');
  assert.equal(outcome(() => resolveInside(root, 'out/x.txt')), 'E_ESCAPE_ROOT');
  assert.equal(outcome(() => writeFileInside(root, 'out/x.txt', 'x')), 'E_ESCAPE_ROOT');
  assert.equal(existsSync(join(outside, 'x.txt')), false);
});

test('FR-SEC-04 链接后面跟 .. 能绕到根外的写法同样被拒', (t) => {
  const { root, outside } = fixture(t);
  symlinkSync(outside, join(root, 'out'), 'dir');
  // 按字面消掉 .. 会得到 root/outside/secret，看起来在根内；内核实际解析到的是根外。
  assert.equal(outcome(() => resolveInside(root, 'out/../outside/secret')), 'E_ESCAPE_ROOT');
});

test('FR-SEC-04 根内部的符号链接放行，写到了它指向的文件', (t) => {
  const { root, realRoot } = fixture(t);
  symlinkSync('dir', join(root, 'sub', 'alias'), 'dir');
  const written = writeFileInside(root, 'sub/alias/new.txt', 'hello');
  assert.equal(written, join(realRoot, 'sub', 'dir', 'new.txt'));
  assert.equal(readFileSync(join(root, 'sub', 'dir', 'new.txt'), 'utf8'), 'hello');
  // 链接后面再跟 ..，按内核语义解析：指的是链接目标所在的目录，不是链接所在的地方。
  assert.equal(resolveInside(root, 'sub/alias/../sibling.txt'), join(realRoot, 'sub', 'sibling.txt'));
});

test('FR-SEC-04 悬空的符号链接不会被用来在根外建文件', (t) => {
  const { root, realRoot, outside } = fixture(t);
  symlinkSync(join(outside, 'created.txt'), join(root, 'dangle'));
  assert.equal(outcome(() => writeFileInside(root, 'dangle', 'x')), 'E_SYMLINK_LAST_HOP');
  assert.equal(existsSync(join(outside, 'created.txt')), false);
  // 指向根内、但目标还不存在的链接也一样拒绝，保守处理。
  symlinkSync(join(realRoot, 'later.txt'), join(root, 'inside-dangle'));
  assert.equal(outcome(() => writeFileInside(root, 'inside-dangle', 'x')), 'E_SYMLINK_LAST_HOP');
});

test('FR-SEC-04 解析之后最后一跳被换成符号链接：拒绝跟随', (t) => {
  const { realRoot, outside } = fixture(t);
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  symlinkSync(join(outside, 'secret.txt'), join(realRoot, 'sub', 'link'));
  assert.equal(outcome(() => openInsideRoot(realRoot, join(realRoot, 'sub', 'link'), O_WRONLY)), 'E_SYMLINK_LAST_HOP');
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'secret');
});

test('FR-SEC-04 解析之后父目录被换成指向根外的链接：打开后复核，拒绝、不截断、不留文件', (t) => {
  const { realRoot, outside } = fixture(t);
  // 解析的时候 sub/dir 还是真目录，所以这条路径当时是合法的。
  const stale = join(realRoot, 'sub', 'dir', 'new.txt');
  rmSync(join(realRoot, 'sub', 'dir'), { recursive: true });
  symlinkSync(outside, join(realRoot, 'sub', 'dir'), 'dir');
  assert.equal(outcome(() => openInsideRoot(realRoot, stale, O_WRONLY | O_CREAT, 0o644)), 'E_ESCAPE_ROOT');
  assert.equal(existsSync(join(outside, 'new.txt')), false);
  // 根外的同名文件不能被截断。
  writeFileSync(join(outside, 'existing.txt'), '不能被截断');
  assert.equal(outcome(() => writeFileInside(realRoot, 'sub/dir/existing.txt', 'x')), 'E_ESCAPE_ROOT');
  assert.equal(readFileSync(join(outside, 'existing.txt'), 'utf8'), '不能被截断');
});

test('FR-SEC-04 复核通过之后才截断原内容', (t) => {
  const { root, realRoot } = fixture(t);
  writeFileSync(join(root, 'notes.txt'), '一段比较长的旧内容');
  assert.equal(writeFileInside(root, 'notes.txt', '短'), join(realRoot, 'notes.txt'));
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), '短');
});

test('FR-SEC-04 目标是目录或根不存在时失败', (t) => {
  const { root, base } = fixture(t);
  assert.equal(outcome(() => writeFileInside(root, 'sub', 'x')), 'other');
  assert.equal(outcome(() => writeFileInside(root, 'sub/dir/keep.txt/x', 'a')), 'other');
  assert.equal(outcome(() => resolveInside(join(base, 'missing'), 'a.txt')), 'E_NOT_DIRECTORY');
  assert.equal(outcome(() => writeFileInside(join(root, 'sub', 'dir', 'keep.txt'), 'a', 'b')), 'E_NOT_DIRECTORY');
});

test('FR-SEC-04 mkdir 选项决定要不要建父目录', (t) => {
  const { root } = fixture(t);
  assert.equal(outcome(() => writeFileInside(root, 'a/b/c.txt', 'x')), 'other');
  assert.equal(existsSync(join(root, 'a')), false);
  writeFileInside(root, 'a/b/c.txt', 'x', { mkdir: true });
  assert.equal(readFileSync(join(root, 'a', 'b', 'c.txt'), 'utf8'), 'x');
});

test('FR-SEC-04 读取范围：默认只有工作区根，范围之外要显式授权', (t) => {
  const { base, root, realRoot, outside, realOutside } = fixture(t);
  writeFileSync(join(outside, 'note.txt'), 'hi');
  const scope = createReadScope({ workspaceRoot: root });
  assert.deepEqual(scope.roots, [realRoot]);
  assert.equal(scope.assertReadable('sub/dir/keep.txt'), join(realRoot, 'sub', 'dir', 'keep.txt'));
  assert.equal(scope.isReadable('../outside/note.txt'), false);
  assert.equal(outcome(() => scope.assertReadable('../outside/note.txt')), 'E_ESCAPE_ROOT');
  // 工作区里指向别处的链接，不会让链接目标变得可读。
  symlinkSync(outside, join(root, 'out'), 'dir');
  assert.equal(scope.isReadable('out/note.txt'), false);
  assert.equal(scope.isReadable('/etc/hosts'), false);

  const granted = createReadScope({ workspaceRoot: root, grantedRoots: [outside] });
  assert.deepEqual(granted.roots, [realRoot, realOutside]);
  assert.equal(granted.assertReadable(join(outside, 'note.txt')), `${realOutside}/note.txt`);
  // 经工作区内的链接进入已授权的目录，最终落在授权范围内。
  assert.equal(granted.isReadable('out/note.txt'), true);
  assert.equal(granted.isReadable('/etc/hosts'), false);
  // 授权目录必须真实存在，否则创建读取范围时直接报错，不会悄悄少一个目录。
  assert.equal(
    outcome(() => createReadScope({ workspaceRoot: root, grantedRoots: [join(base, 'missing')] })),
    'E_NOT_DIRECTORY',
  );
});
