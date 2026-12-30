/**
 * 统一 diff 解析的测试。除少数手写用例外，输入都来自真实的 git（离线临时仓库）。
 * 标题里的编号对应 `02-需求文档.md`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPath, newSideLines, oldSideLines, parseUnifiedDiff, toFileDiff } from './diff.ts';

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  LC_ALL: 'C',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV, encoding: 'utf8' });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-diff-'));
  git(dir, 'init', '-q');
  return dir;
}

function commitAll(dir: string, message: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function octalQuoted(name: string): string {
  return `"${[...Buffer.from(name, 'utf8')].map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('')}"`;
}

test('FR-REV-01：修改的文件能解析出块、行类型、行号和增删计数', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'a.txt'), 'one\n2\nthree\nfour\nfive\nsix\n');
    const parsed = parseUnifiedDiff(git(dir, 'diff'));
    assert.equal(parsed.length, 1);
    const file = parsed[0]!;
    assert.equal(file.path, 'a.txt');
    assert.equal(file.kind, 'modified');
    assert.equal(file.hunks.length, 1);
    const hunk = file.hunks[0]!;
    assert.equal(hunk.oldStart, 1);
    assert.equal(hunk.oldLines, 5);
    assert.equal(hunk.newStart, 1);
    assert.equal(hunk.newLines, 6);
    assert.deepEqual(
      hunk.lines.map((item) => [item.type, item.text]),
      [['context', 'one'], ['del', 'two'], ['add', '2'], ['context', 'three'], ['context', 'four'], ['context', 'five'], ['add', 'six']],
    );
    assert.deepEqual(
      hunk.lines.map((item) => [item.oldNo, item.newNo]),
      [[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [5, 5], [null, 6]],
    );
    assert.equal(file.additions, 2);
    assert.equal(file.deletions, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：相隔较远的两处改动是两个块，各自的行号独立计数', () => {
  const dir = makeRepo();
  try {
    const body = (first: string, last: string): string => [first, ...Array.from({ length: 10 }, (_, index) => `mid${index}`), last].join('\n') + '\n';
    writeFileSync(join(dir, 'b.txt'), body('first', 'last'));
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'b.txt'), body('FIRST', 'LAST'));
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.hunks.length, 2);
    const [first, second] = file.hunks;
    const addedFirst = first!.lines.find((item) => item.type === 'add')!;
    assert.equal(addedFirst.text, 'FIRST');
    assert.equal(addedFirst.newNo, 1);
    assert.equal(addedFirst.oldNo, null);
    assert.equal(second!.lines.at(-1)!.text, 'LAST');
    assert.equal(second!.lines.at(-1)!.newNo, 12);
    assert.equal(second!.lines.at(-1)!.oldNo, null);
    const deletedLast = second!.lines.find((item) => item.type === 'del')!;
    assert.equal(deletedLast.text, 'last');
    assert.equal(deletedLast.oldNo, 12);
    // git 会在块头部带上所在的章节标题。
    assert.equal(second!.heading, 'mid6');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：新增的文件', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'base.txt'), 'base\n');
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'new.txt'), 'hello\nworld\n');
    // 未跟踪的文件默认不出现在 diff 里；登记为“打算添加”后才会出现。
    git(dir, 'add', '-N', 'new.txt');
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.path, 'new.txt');
    assert.equal(file.kind, 'added');
    assert.equal(file.oldPath, null);
    assert.equal(file.newMode, '100644');
    assert.deepEqual(file.hunks[0]!.lines.map((item) => [item.type, item.newNo]), [['add', 1], ['add', 2]]);
    assert.equal(file.additions, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：删除的文件没有 `+++` 路径，路径仍然正确', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'gone.txt'), 'bye\n');
    commitAll(dir, 'init');
    rmSync(join(dir, 'gone.txt'));
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.path, 'gone.txt');
    assert.equal(file.kind, 'deleted');
    assert.equal(file.oldMode, '100644');
    assert.deepEqual(file.hunks[0]!.lines.map((item) => [item.type, item.oldNo]), [['del', 1]]);
    assert.equal(file.deletions, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：重命名能拿到新旧路径', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'old name.txt'), 'same content\n');
    commitAll(dir, 'init');
    renameSync(join(dir, 'old name.txt'), join(dir, 'new name.txt'));
    git(dir, 'add', '-A');
    const file = parseUnifiedDiff(git(dir, 'diff', '--cached', '-M'))[0]!;
    assert.equal(file.kind, 'renamed');
    assert.equal(file.oldPath, 'old name.txt');
    assert.equal(file.path, 'new name.txt');
    assert.equal(file.hunks.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：重命名同时改了内容', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'before.md'), 'line one\nline two\nline three\nline four\n');
    commitAll(dir, 'init');
    renameSync(join(dir, 'before.md'), join(dir, 'after.md'));
    writeFileSync(join(dir, 'after.md'), 'line one\nline TWO\nline three\nline four\n');
    git(dir, 'add', '-A');
    const file = parseUnifiedDiff(git(dir, 'diff', '--cached', '-M'))[0]!;
    assert.equal(file.kind, 'renamed');
    assert.equal(file.path, 'after.md');
    assert.equal(file.oldPath, 'before.md');
    assert.equal(file.additions, 1);
    assert.equal(file.deletions, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：二进制文件标记为 binary，不产生块', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'a.bin'), Buffer.from([9, 9, 9, 0, 0, 255]));
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.path, 'a.bin');
    assert.equal(file.kind, 'modified');
    assert.equal(file.isBinary, true);
    assert.equal(file.hunks.length, 0);
    assert.equal(toFileDiff(file).isBinary, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：只改了可执行权限', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho hi\n');
    commitAll(dir, 'init');
    chmodSync(join(dir, 'run.sh'), 0o755);
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.kind, 'modified');
    assert.equal(file.oldMode, '100644');
    assert.equal(file.newMode, '100755');
    assert.equal(file.hunks.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：文件末尾没有换行符时记下来', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'c.txt'), 'one\ntwo');
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'c.txt'), 'one\nTWO');
    const lines = parseUnifiedDiff(git(dir, 'diff'))[0]!.hunks[0]!.lines;
    const deleted = lines.find((item) => item.type === 'del')!;
    const added = lines.find((item) => item.type === 'add')!;
    assert.equal(deleted.noNewline, true);
    assert.equal(added.noNewline, true);
    assert.equal(lines[0]!.noNewline, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：CRLF 行尾不混进内容', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'd.txt'), 'alpha\r\nbeta\r\n');
    commitAll(dir, 'init');
    writeFileSync(join(dir, 'd.txt'), 'alpha\r\nBETA\r\n');
    const lines = parseUnifiedDiff(git(dir, 'diff'))[0]!.hunks[0]!.lines;
    assert.deepEqual(
      lines.map((item) => item.text),
      ['alpha', 'beta', 'BETA'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-01：中文文件名被 git 转义成八进制时能还原', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, '说明.md'), '# 标题\n');
    commitAll(dir, 'init');
    writeFileSync(join(dir, '说明.md'), '# 标题\n\n正文\n');
    const file = parseUnifiedDiff(git(dir, 'diff'))[0]!;
    assert.equal(file.path, '说明.md');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanPath：还原 C 风格引号里的转义', () => {
  assert.equal(cleanPath('a/src/x.ts'), 'src/x.ts');
  assert.equal(cleanPath('/dev/null'), null);
  assert.equal(cleanPath(octalQuoted('安装.md')), '安装.md');
  assert.equal(cleanPath('"a/tab\\tname.txt"'), 'tab\tname.txt');
  assert.equal(cleanPath('"a/quote\\"name.txt"'), 'quote"name.txt');
});

test('FR-REV-01：多个文件、乱序的头部信息都能分开', () => {
  const text = [
    'diff --git a/x.ts b/x.ts',
    'index 1111111..2222222 100644',
    '--- a/x.ts',
    '+++ b/x.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/y.json b/y.json',
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    '+++ b/y.json',
    '@@ -0,0 +1 @@',
    '{}',
    'diff --git a/z.png b/z.png',
    'index 4444444..5555555 100644',
    'Binary files a/z.png and b/z.png differ',
    '',
  ].join('\n');
  const parsed = parseUnifiedDiff(text);
  assert.deepEqual(parsed.map((item) => item.path), ['x.ts', 'y.json', 'z.png']);
  assert.deepEqual(parsed.map((item) => item.kind), ['modified', 'added', 'modified']);
  assert.deepEqual(parsed.map((item) => item.isBinary), [false, false, true]);
  // 省略了计数的头部（`-1 +1`）表示一行。
  assert.equal(parsed[0]!.hunks[0]!.oldLines, 1);
  assert.equal(parsed[0]!.hunks[0]!.newLines, 1);
});

test('空输入或不是 diff 的文本不会报错', () => {
  assert.deepEqual(parseUnifiedDiff(''), []);
  assert.deepEqual(parseUnifiedDiff('hello\nworld\n'), []);
  assert.deepEqual(parseUnifiedDiff('diff --git a/x b/x\n@@ -1 +1 @@\n+only\n'), [
    { path: 'x', oldPath: null, kind: 'modified', isBinary: false, oldMode: null, newMode: null, additions: 1, deletions: 0,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, heading: null, lines: [{ type: 'add', oldNo: null, newNo: 1, text: 'only', noNewline: false }] }] },
  ]);
});

test('newSideLines / oldSideLines：各给一侧的行，带行号，不重复', () => {
  const file = parseUnifiedDiff(['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,4 @@', ' keep', '-gone', '+added', ' tail', '+last', ''].join('\n'))[0]!;
  assert.deepEqual(newSideLines(file), [
    { line: 1, text: 'keep', type: 'context' },
    { line: 2, text: 'added', type: 'add' },
    { line: 3, text: 'tail', type: 'context' },
    { line: 4, text: 'last', type: 'add' },
  ]);
  assert.deepEqual(oldSideLines(file), [
    { line: 1, text: 'keep', type: 'context' },
    { line: 2, text: 'gone', type: 'del' },
    { line: 3, text: 'tail', type: 'context' },
  ]);
  // 契约里的线上形状。
  assert.deepEqual(toFileDiff(file), {
    path: 'x', oldPath: null, status: 'modified', additions: 2, deletions: 1, isBinary: false, hunks: file.hunks,
  });
});
