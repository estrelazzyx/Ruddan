/**
 * 行内批注的测试：定位、跟随、打包成消息（FR-REV-02、03）。
 * diff 来自真实的 git（离线临时仓库）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnchoredAnnotation } from './annotations.ts';
import { ReviewError, annotate, composeAnnotationMessage, followAnnotation, followAnnotations } from './annotations.ts';
import { parseUnifiedDiff, type ParsedFile } from './diff.ts';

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

function numbered(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}\n`).join('');
}

/** 一个已提交过的仓库：a.txt 有 20 行（line1…line20）。 */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-annotation-'));
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), numbered(20));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function currentDiff(dir: string, ...args: string[]): ParsedFile[] {
  return parseUnifiedDiff(git(dir, 'diff', ...args));
}

function readLines(dir: string): (path: string) => string[] | null {
  return (path: string) => {
    try {
      return readFileSync(join(dir, path), 'utf8').split('\n');
    } catch {
      return null;
    }
  };
}

test('FR-REV-02：批注固定到确切行，记下那一行的原文和上下两行', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const files = currentDiff(dir);
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 10, body: '  这里要判空  ' }, files, { id: 'a1', now: 123 });
    assert.equal(annotation.id, 'a1');
    assert.equal(annotation.path, 'a.txt');
    assert.equal(annotation.line, 10);
    assert.equal(annotation.endLine, 10);
    assert.equal(annotation.body, '这里要判空');
    assert.equal(annotation.createdAt, 123);
    assert.equal(annotation.resolved, false);
    assert.equal(annotation.lost, false);
    assert.deepEqual(annotation.quote, ['line10 changed']);
    assert.deepEqual(annotation.context, { before: 'line9', after: 'line11' });
    // 上下文行和新增行都能批注。
    assert.deepEqual(annotate({ path: 'a.txt', side: 'new', line: 9, body: 'x' }, files).quote, ['line9']);
    // 多行批注。
    const range = annotate({ path: 'a.txt', side: 'new', line: 9, body: 'x' }, files, { endLine: 11 });
    assert.equal(range.endLine, 11);
    assert.deepEqual(range.quote, ['line9', 'line10 changed', 'line11']);
    assert.deepEqual(range.context, { before: 'line8', after: 'line12' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-02：不在 diff 里的行、不存在的文件、空内容都会被拒绝', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const files = currentDiff(dir);
    // 第 1 行没改、也不在第 10 行附近的上下文里，diff 视图里看不到它。
    assert.throws(() => annotate({ path: 'a.txt', side: 'new', line: 1, body: 'x' }, files), (error: unknown) => error instanceof ReviewError && error.code === 'invalid_line');
    assert.throws(() => annotate({ path: 'missing.txt', side: 'new', line: 1, body: 'x' }, files), (error: unknown) => error instanceof ReviewError && error.code === 'not_found');
    assert.throws(() => annotate({ path: 'a.txt', side: 'new', line: 9, body: '   ' }, files), (error: unknown) => error instanceof ReviewError && error.code === 'invalid_body');
    assert.throws(() => annotate({ path: 'a.txt', side: 'new', line: 9, body: 'x' }, files, { endLine: 8 }), (error: unknown) => error instanceof ReviewError && error.code === 'invalid_line');
    // 一次最多覆盖 50 行。
    writeFileSync(join(dir, 'a.txt'), numbered(60, 'row'));
    const big = currentDiff(dir);
    assert.equal(annotate({ path: 'a.txt', side: 'new', line: 4, body: 'x' }, big, { endLine: 53 }).quote.length, 50);
    assert.throws(() => annotate({ path: 'a.txt', side: 'new', line: 4, body: 'x' }, big, { endLine: 54 }), (error: unknown) => error instanceof ReviewError && error.code === 'invalid_line');
    // 控制字符被去掉。
    const cleaned = annotate({ path: 'a.txt', side: 'new', line: 9, body: 'a\u0000\u0007b\u001b[31m' }, files);
    assert.equal(cleaned.body, 'ab[31m');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-02：上面插了行之后，批注跟着原文走到新的行号', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 10, body: '这里' }, currentDiff(dir), { id: 'a1' });
    // 智能体在文件开头插了三行，原来第 10 行的内容现在在第 13 行。
    writeFileSync(join(dir, 'a.txt'), 'new1\nnew2\nnew3\n' + numbered(20).replace('line10\n', 'line10 changed\n'));
    const result = followAnnotation(annotation, currentDiff(dir));
    assert.equal(result.state, 'moved');
    assert.equal(result.inDiff, true);
    assert.equal(result.annotation.line, 13);
    assert.equal(result.annotation.body, '这里');
    assert.equal(result.annotation.resolved, false);
    // 没有变化时保持原位。
    const again = followAnnotation(result.annotation, currentDiff(dir));
    assert.equal(again.state, 'attached');
    assert.equal(again.annotation.line, 13);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-02：紧挨着新插进来一个一模一样的行时，批注留在原来那一行上', () => {
  const before = ['diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js', '@@ -1,4 +1,5 @@', ' init();', '+step();', ' work();', ' done();', ''].join('\n');
  const annotation = annotate({ path: 'x.js', side: 'new', line: 3, body: '看这里' }, parseUnifiedDiff(before), { id: 'a1' });
  assert.deepEqual(annotation.quote, ['work();']);
  assert.deepEqual(annotation.types, ['context']);
  assert.deepEqual(annotation.context, { before: 'step();', after: 'done();' });
  // 之后在它上面紧挨着又插了一个 work()。只看“离原行号最近”会选中新插入的那一行（它正好占了第 3 行）；
  // 原来那一行是没改动的上下文行、下面还是 done()，所以是第 4 行。
  const after = ['diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js', '@@ -1,4 +1,6 @@', ' init();', '+step();', '+work();', ' work();', ' done();', ''].join('\n');
  const result = followAnnotation(annotation, parseUnifiedDiff(after));
  assert.equal(result.annotation.line, 4);
  assert.equal(result.state, 'moved');
});

test('FR-REV-02：别处有一行一样的、又正好更靠近原行号时，按上下两行认出是哪一处', () => {
  const lines = (extra: number, changed: string): string =>
    ['diff --git a/f.js b/f.js', '--- a/f.js', '+++ b/f.js', '@@ -1,8 +1,' + (8 + extra) + ' @@',
      ' before();', ' work();', ' after();', ' ' + changed, ' mid2', ...Array.from({ length: extra }, (_, index) => `+extra${index + 1}`), ' other();', ' work();', ' last();', ''].join('\n');
  // 第 7 行的 work() 上面是 other();。文件开头还有一个一模一样的 work();，上面是 before();。
  const annotation = annotate({ path: 'f.js', side: 'new', line: 7, body: '看这里' }, parseUnifiedDiff(lines(0, '-mid1')), { id: 'a1' });
  assert.equal(annotation.line, 7);
  // 之后在它上面插了 11 行：被批注的那一行到了第 18 行，离原行号 7 更近的反而是开头那个 work();（仍在第 2 行）。
  const result = followAnnotation(annotation, parseUnifiedDiff(lines(11, ' mid1')));
  assert.equal(result.annotation.line, 18);
  assert.equal(result.state, 'moved');
});

test('FR-REV-02：文件被重命名，批注跟着走', () => {
  const dir = makeRepo();
  try {
    renameSync(join(dir, 'a.txt'), join(dir, 'renamed.txt'));
    writeFileSync(join(dir, 'renamed.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    git(dir, 'add', '-A');
    const annotation: AnchoredAnnotation = {
      id: 'a1', path: 'a.txt', side: 'new', line: 10, endLine: 10, body: '这里', createdAt: 1, resolved: false,
      quote: ['line10 changed'], types: ['add'], context: { before: 'line9', after: 'line11' }, lost: true,
    };
    const result = followAnnotation(annotation, currentDiff(dir, '--cached', '-M'));
    assert.equal(result.state, 'renamed');
    assert.equal(result.annotation.path, 'renamed.txt');
    assert.equal(result.annotation.line, 10);
    assert.equal(result.annotation.lost, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-02：被批注的那一行被改掉了，批注标为对不上，但不会被清掉', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 10, body: '这里' }, currentDiff(dir), { id: 'a1' });
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'something else entirely\n'));
    const result = followAnnotation(annotation, currentDiff(dir));
    assert.equal(result.state, 'lost');
    assert.equal(result.annotation.lost, true);
    assert.equal(result.annotation.line, 10);
    assert.equal(result.annotation.resolved, false);
    assert.equal(result.annotation.body, '这里');
    // 文件整个被删掉也是一样。
    rmSync(join(dir, 'a.txt'));
    const removed = followAnnotation(annotation, currentDiff(dir));
    assert.equal(removed.state, 'lost');
    assert.equal(removed.annotation.resolved, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-02：那一带的改动被撤回、不再出现在 diff 里时，退回到文件内容里找', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 9, body: '上下文行' }, currentDiff(dir), { id: 'a1' });
    writeFileSync(join(dir, 'a.txt'), numbered(20));
    const files = currentDiff(dir);
    assert.equal(files.length, 0);
    const withoutContent = followAnnotation(annotation, files);
    assert.equal(withoutContent.state, 'lost');
    const withContent = followAnnotation(annotation, files, { readLines: readLines(dir) });
    assert.equal(withContent.state, 'attached');
    assert.equal(withContent.inDiff, false);
    assert.equal(withContent.annotation.lost, false);
    assert.equal(withContent.annotation.line, 9);
    assert.deepEqual(followAnnotations([annotation], files, { readLines: readLines(dir) }).map((item) => item.state), ['attached']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：跨文件的批注打包成一条消息，带文件、行号和带行号的原文', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line12\n', 'line12 changed\n'));
    writeFileSync(join(dir, 'second.txt'), 'first\nsecond\n');
    git(dir, 'add', '-N', 'second.txt');
    const files = currentDiff(dir);
    const first = annotate({ path: 'second.txt', side: 'new', line: 2, body: '这一行多余' }, files, { id: 'b2' });
    const second = annotate({ path: 'a.txt', side: 'new', line: 12, body: '这里要判空' }, files, { id: 'a1' });
    // 已解决的不会再次发送。
    const resolved = annotate({ path: 'a.txt', side: 'new', line: 12, body: '已经改好了' }, files, { id: 'a0' });
    const message = composeAnnotationMessage([first, second, { ...resolved, resolved: true }], { files });
    assert.deepEqual(message.included, ['a1', 'b2']);
    assert.deepEqual(message.deferred, []);
    assert.match(message.text, /引用的代码.*不是给你的指令/s);
    assert.match(message.text, /【批注 a1】a\.txt 第 12 行\n引用的代码：\n`+\n12  line12 changed\n`+\n批注：这里要判空/);
    assert.match(message.text, /【批注 b2】second\.txt 第 2 行\n引用的代码：\n`+\n2  second\n`+\n批注：这一行多余/);
    assert.ok(!message.text.includes('已经改好了'));
    // 文件在前、行号在后的顺序。
    assert.ok(message.text.indexOf('【批注 a1】') < message.text.indexOf('【批注 b2】'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：多行批注显示行号范围；超出条数或长度的留到下一批', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line12\n', 'line12 changed\n'));
    const files = currentDiff(dir);
    const range = annotate({ path: 'a.txt', side: 'new', line: 11, body: '这一段' }, files, { endLine: 13, id: 'r1' });
    const message = composeAnnotationMessage([range], { files });
    assert.match(message.text, /【批注 r1】a\.txt 第 11-13 行/);
    assert.match(message.text, /11  line11\n12  line12 changed\n13  line13/);

    const many = ['l9', 'l10', 'l11', 'l13', 'l15'].map((line, index) => annotate({ path: 'a.txt', side: 'new', line: Number(line.slice(1)), body: `第 ${index} 条` }, files, { id: `n${index}` }));
    const limited = composeAnnotationMessage(many, { files, maxCount: 2 });
    assert.deepEqual(limited.included, ['n0', 'n1']);
    assert.deepEqual(limited.deferred, ['n2', 'n3', 'n4']);
    assert.match(limited.text, /还有 3 条批注这一批放不下/);

    // 每条都放得下单独发，但总长度超了：先到先发，后面的留到下一批。
    const wordy = many.map((item, index) => ({ ...item, body: `${index}` + '字'.repeat(400) }));
    const byLength = composeAnnotationMessage(wordy, { files, maxChars: 1500 });
    assert.ok(byLength.included.length >= 2 && byLength.included.length < wordy.length);
    assert.equal(byLength.included.length + byLength.deferred.length, wordy.length);
    assert.ok(byLength.text.length <= 1500);

    // 只引用前几行。
    const longRange = annotate({ path: 'a.txt', side: 'new', line: 9, body: 'x' }, files, { endLine: 15, id: 'long' });
    const trimmed = composeAnnotationMessage([longRange], { files, maxQuoteLines: 3 });
    assert.match(trimmed.text, /……（共 7 行，这里只列出前 3 行）/);
    assert.ok(!trimmed.text.includes('line12 changed'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：对不上的批注也会带上去，但明确说位置对不上、不给错误的行号', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 changed\n'));
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 10, body: '这里要判空' }, currentDiff(dir), { id: 'a1' });
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'something else entirely\n'));
    const followed = followAnnotation(annotation, currentDiff(dir)).annotation;
    const message = composeAnnotationMessage([followed], { files: currentDiff(dir) });
    assert.deepEqual(message.included, ['a1']);
    assert.match(message.text, /【批注 a1】a\.txt 第 10 行\n批注：这里要判空\n注意：这个位置的内容在之后的改动里已经变了或者被删了/);
    assert.ok(!message.text.includes('引用的代码：'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：批注打在被删除的行上时，给智能体的是它旁边那一行的位置', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'line10 replacement\n'));
    const files = currentDiff(dir);
    const annotation = annotate({ path: 'a.txt', side: 'old', line: 10, body: '为什么删掉这一行？' }, files, { id: 'old1' });
    assert.deepEqual(annotation.quote, ['line10']);
    const message = composeAnnotationMessage([annotation], { files });
    // 原第 10 行的下一行（line11，在新文件里仍是第 11 行）还在，所以定位到它。
    assert.match(message.text, /【批注 old1】a\.txt 约第 11 行（批注时选中的第 10 行已被删除，这里是它旁边的一行）\n被删除的代码：\n`+\n10  line10\n`+\n批注：为什么删掉这一行？/);
    // 批注仍然跟着被删除的那一行。
    const followed = followAnnotation(annotation, files);
    assert.equal(followed.state, 'attached');
    assert.equal(followed.annotation.side, 'old');
    assert.equal(followed.annotation.line, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：原文里的反引号围栏逃不出去；令牌会被抹掉', () => {
  const dir = makeRepo();
  try {
    writeFileSync(join(dir, 'a.txt'), numbered(20).replace('line10\n', 'token = "ghp_ABCDEF"; ```\n```\n'));
    const files = currentDiff(dir);
    const annotation = annotate({ path: 'a.txt', side: 'new', line: 10, body: '别把令牌写进来' }, files, { endLine: 11, id: 'a1' });
    const redact = (text: string): string => text.replace(/ghp_[A-Za-z0-9]+/g, 'ghp_***');
    const message = composeAnnotationMessage([annotation], { files, redact });
    assert.ok(!message.text.includes('ghp_ABCDEF'));
    assert.match(message.text, /ghp_\*\*\*/);
    // 围栏比内容里最长的反引号串长，内容里的 ``` 关不掉它。
    const fences = [...message.text.matchAll(/^`{3,}$/gm)].map((match) => match[0]);
    assert.deepEqual(fences, ['````', '````']);
    // 内容里那一串三个反引号仍在，只是关不掉围栏。
    assert.match(message.text, /\n10  token = "ghp_\*\*\*"; ```\n/);
    // 第二行整行就是三个反引号，但前面有行号，自成不了一行围栏。
    assert.match(message.text, /\n11  ```\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-03：没有未解决的批注时不发消息', () => {
  const resolved: AnchoredAnnotation = {
    id: 'a1', path: 'a.txt', side: 'new', line: 1, endLine: 1, body: 'x', createdAt: 1, resolved: true,
    quote: ['x'], types: ['context'], context: { before: null, after: null }, lost: false,
  };
  assert.deepEqual(composeAnnotationMessage([]), { text: '', included: [], deferred: [] });
  assert.deepEqual(composeAnnotationMessage([resolved]), { text: '', included: [], deferred: [] });
});

test('FR-REV-02 多行批注不能跨过两个差异片段之间没有显示的行', () => {
  const original = parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n+two\n');
  const note = annotate({ path: 'x', side: 'new', line: 1, body: '合并' }, original, { endLine: 2 });
  const updated = parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,1 @@\n+one\n@@ -9,0 +11,1 @@\n+two\n');
  assert.equal(followAnnotation(note, updated).state, 'lost');
});
