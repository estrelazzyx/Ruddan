/**
 * 变更包的测试：组装与哈希、风险标记、“实际改了什么”、阅读顺序、提交信息与 PR 描述（FR-REV-01、04、07、09、10）。
 * diff 来自真实的 git（离线临时仓库）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Evidence } from '@marina/contracts';
import { parseUnifiedDiff, type ParsedFile } from './diff.ts';
import { assembleChangePackage, categorize, composeDescription, detectRiskFlags, packageHash, readingOrder, summarizeChanges } from './package.ts';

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
  const dir = mkdtempSync(join(tmpdir(), 'marina-package-'));
  git(dir, 'init', '-q');
  git(dir, 'checkout', '-q', '-b', 'main');
  return dir;
}

function commitAll(dir: string, message: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const PASSED: Evidence = {
  status: 'passed',
  checks: [{ name: 'verify', command: 'npm test', status: 'passed', durationMs: 12_300, summary: '通过（退出码 0，耗时 12.3 秒）' }],
  boundCheckpointId: 'cp-1',
  generatedAt: 1,
  expiredAt: null,
};

test('FR-REV-01：变更包从 diff 文本组装，四种来源都如实记录，哈希只取决于内容', () => {
  const dir = makeRepo();
  try {
    write(dir, 'src/a.ts', 'export const a = 1;\n');
    commitAll(dir, 'init');
    git(dir, 'checkout', '-q', '-b', 'feature');
    write(dir, 'src/a.ts', 'export const a = 2;\n');
    commitAll(dir, 'change');
    const diffText = git(dir, 'diff', 'main...feature');
    const sources = ['turn', 'uncommitted', 'branch', 'commits'] as const;
    for (const source of sources) {
      const pkg = assembleChangePackage({ threadId: 't1', source, diffText, base: 'main', head: 'feature', evidence: PASSED, agentNotes: '  把 a 改成 2  ', annotations: [], pr: null, now: 42 });
      assert.equal(pkg.threadId, 't1');
      assert.equal(pkg.source, source);
      assert.equal(pkg.additions, 1);
      assert.equal(pkg.deletions, 1);
      assert.equal(pkg.diff.length, 1);
      assert.equal(pkg.diff[0]!.path, 'src/a.ts');
      assert.equal(pkg.diff[0]!.hunks.length, 1);
      assert.equal(pkg.evidence, PASSED);
      assert.equal(pkg.agentNotes, '把 a 改成 2');
      assert.equal(pkg.pr, null);
      assert.equal(pkg.generatedAt, 42);
      assert.deepEqual(pkg.merge, { recommended: true, reasons: [] });
    }
    // 哈希：同样的内容同样的值；来源、基准、终点、内容任何一样变了都会变；与时间、批注、证据无关。
    const hash = (source: (typeof sources)[number], diff: string, base: string | null = 'main', head: string | null = 'feature'): string => packageHash({ source, base, head, diffText: diff });
    assert.equal(hash('branch', diffText), hash('branch', diffText));
    assert.notEqual(hash('branch', diffText), hash('turn', diffText));
    assert.notEqual(hash('branch', diffText), hash('branch', diffText, 'develop'));
    assert.notEqual(hash('branch', diffText), hash('branch', diffText, 'main', 'other'));
    assert.notEqual(hash('branch', diffText), hash('branch', `${diffText}+x`));
    const later = assembleChangePackage({ threadId: 't1', source: 'branch', diffText, base: 'main', head: 'feature', evidence: PASSED, now: 9_999 });
    assert.equal(later.hash, packageHash({ source: 'branch', base: 'main', head: 'feature', diffText }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-09：敏感路径、锁文件、迁移脚本、大范围删除都会在变更包顶部提示', () => {
  const dir = makeRepo();
  try {
    write(dir, '.env', 'OLD=1\n');
    write(dir, '.env.example', 'KEY=\n');
    write(dir, 'package-lock.json', '{}\n');
    write(dir, 'big.txt', `${'line\n'.repeat(400)}`);
    commitAll(dir, 'init');
    write(dir, '.env', 'OLD=1\nNEW=2\n');
    write(dir, '.env.example', 'KEY=\nANOTHER=\n');
    write(dir, '.env.production', 'SECRET=1\n');
    write(dir, 'package-lock.json', '{"changed":true}\n');
    write(dir, 'migrations/2024_05_06_add_users.sql', 'CREATE TABLE users;\n');
    write(dir, 'deploy/service-account-prod.json', '{}\n');
    write(dir, 'big.txt', 'line\n');
    git(dir, 'add', '-A');
    const files = parseUnifiedDiff(git(dir, 'diff', '--cached'));
    const flags = detectRiskFlags(files);
    assert.deepEqual(flags.map((flag) => flag.kind), ['sensitivePath', 'lockfile', 'migration', 'largeDeletion']);
    const sensitive = flags[0]!.message;
    assert.ok(sensitive.includes('.env、') && sensitive.includes('.env.production') && sensitive.includes('deploy/service-account-prod.json'));
    // 样例文件不算机密。
    assert.ok(!sensitive.includes('.env.example'));
    assert.match(flags[1]!.message, /改动了锁文件 package-lock\.json/);
    assert.match(flags[2]!.message, /含数据库迁移脚本 migrations\/2024_05_06_add_users\.sql/);
    assert.match(flags[3]!.message, /大范围删除：big\.txt（−399）/);

    // 与其他未合并线程改了同一文件。
    const overlap = detectRiskFlags(files, { overlapPaths: ['package-lock.json', 'not-changed.txt'] });
    const last = overlap.at(-1)!;
    assert.equal(last.kind, 'overlap');
    assert.match(last.message, /与其他未合并的线程改动了同一文件：package-lock\.json/);

    // 没有风险时没有标记。
    write(dir, 'plain.txt', 'hi\n');
    assert.deepEqual(detectRiskFlags(parseUnifiedDiff(git(dir, 'diff', '--cached', '--', 'plain.txt'))), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-04：不看智能体的说明，只看 diff 就能知道实际改了什么，并指出说明里没提到的文件', () => {
  const dir = makeRepo();
  try {
    write(dir, 'src/app.ts', 'a\n');
    write(dir, 'src/hidden.ts', 'a\n');
    write(dir, 'src/app.test.ts', 'a\n');
    write(dir, 'README.md', 'a\n');
    write(dir, 'package-lock.json', '{}\n');
    commitAll(dir, 'init');
    write(dir, 'src/app.ts', 'a\nb\nc\n');
    write(dir, 'src/hidden.ts', 'a\nb\n');
    write(dir, 'src/app.test.ts', 'a\nb\n');
    write(dir, 'README.md', 'a\nb\n');
    write(dir, 'package-lock.json', '{"x":1}\n');
    write(dir, 'docs/guide.md', 'new\n');
    git(dir, 'add', '-A');
    const files = parseUnifiedDiff(git(dir, 'diff', '--cached'));
    const summary = summarizeChanges(files, '修改了 `./src/app.ts` 和 README.md，补了 app.test.ts。');
    assert.equal(summary.files, 6);
    assert.equal(summary.additions, 7);
    assert.equal(summary.deletions, 1);
    assert.deepEqual(summary.categories, { source: 2, test: 1, config: 0, doc: 2, mechanical: 1 });
    assert.deepEqual(summary.mechanical, { files: 1, additions: 1, deletions: 1 });
    assert.deepEqual(summary.areas, [
      { area: 'src', files: 3, additions: 4, deletions: 0 },
      { area: '.', files: 2, additions: 2, deletions: 1 },
      { area: 'docs', files: 1, additions: 1, deletions: 0 },
    ]);
    // 说明里按文件名提到的 app.test.ts 也算提到。改了但没提到的：机械性改动（锁文件）不列，
    // 所以只剩 hidden.ts 和 docs/guide.md；改动量大的在前，一样大按路径排。
    assert.deepEqual(summary.unmentioned, ['docs/guide.md', 'src/hidden.ts']);
    // 没有说明时，全部非机械性改动都算没提到。
    const silent = summarizeChanges(files, '');
    assert.deepEqual(silent.unmentioned, ['src/app.ts', 'README.md', 'docs/guide.md', 'src/app.test.ts', 'src/hidden.ts']);
    // 重命名：说明里提到旧路径也算提到。
    const renamed: ParsedFile = { path: 'src/new.ts', oldPath: 'src/old.ts', kind: 'renamed', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 3, deletions: 0 };
    assert.deepEqual(summarizeChanges([renamed], '把 src/old.ts 改名了').unmentioned, []);
    assert.deepEqual(summarizeChanges([renamed], '没说').unmentioned, ['src/new.ts']);
    // 只有机械性改动时，读的人一眼能看出来不用逐行看。
    const onlyLock = summarizeChanges(files.filter((file) => file.path === 'package-lock.json'));
    assert.deepEqual(onlyLock.mechanical, { files: 1, additions: 1, deletions: 1 });
    assert.deepEqual(onlyLock.unmentioned, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-10：阅读顺序是源码、测试、配置、文档在前，机械性改动排到最后', () => {
  const paths = ['package-lock.json', 'zz/last/source.ts', 'README.md', 'src/app.test.ts', 'src/app.ts', 'dist/bundle.js', 'tsconfig.json', 'logo.png'];
  const files: ParsedFile[] = paths.map((path) => ({ path, oldPath: null, kind: 'modified', isBinary: path.endsWith('.png'), oldMode: null, newMode: null, hunks: [], additions: 1, deletions: 0 }));
  assert.deepEqual(readingOrder(files).map((file) => file.path), [
    'src/app.ts',
    'zz/last/source.ts',
    'src/app.test.ts',
    'tsconfig.json',
    'README.md',
    'dist/bundle.js',
    'logo.png',
    'package-lock.json',
  ]);
  assert.equal(categorize('pnpm-lock.yaml'), 'mechanical');
  assert.equal(categorize('src/x.test.tsx'), 'test');
  assert.equal(categorize('tests/helpers/setup.ts'), 'test');
  assert.equal(categorize('docs/api.md'), 'doc');
  assert.equal(categorize('.github/workflows/ci.yml'), 'config');
  assert.equal(categorize('src/deep/a.ts'), 'source');
});

test('FR-REV-07：提交信息——风格可选，类型推不准时用 feat，由人改；没有标题时从改动生成中性的', () => {
  const dir = makeRepo();
  try {
    write(dir, 'src/a.ts', 'a\nb\nc\n');
    write(dir, 'src/a.test.ts', 'a\nb\nc\n');
    commitAll(dir, 'init');
    write(dir, 'src/a.ts', 'a\nb\nc\nd\n');
    write(dir, 'src/a.test.ts', 'a\nb\nc\nd\n');
    git(dir, 'add', '-A');
    const files = parseUnifiedDiff(git(dir, 'diff', '--cached'));

    const conventional = composeDescription({ kind: 'commit', style: 'conventional', files, evidence: PASSED, summary: '给 a 加了 d' });
    assert.equal(conventional, 'feat: 更新 src/a.ts 等 2 个文件\n\n给 a 加了 d\n\n改动 2 个文件，+2 −0\nsrc/a.ts （+1 −0）\nsrc/a.test.ts （+1 −0）\n');

    const plain = composeDescription({ kind: 'commit', style: 'plain', files, evidence: PASSED });
    assert.equal(plain, '更新 src/a.ts 等 2 个文件\n\n改动 2 个文件，+2 −0\nsrc/a.ts （+1 −0）\nsrc/a.test.ts （+1 −0）\n');

    // 给了标题就不再加类型前缀。
    const titled = composeDescription({ kind: 'commit', style: 'conventional', title: 'fix(a): 修了空值', files, evidence: PASSED });
    assert.ok(titled.startsWith('fix(a): 修了空值\n\n改动 2 个文件'));

    const testsOnly = files.filter((file) => file.path.endsWith('.test.ts'));
    assert.ok(composeDescription({ kind: 'commit', style: 'conventional', files: testsOnly, evidence: PASSED }).startsWith('test: 更新 src/a.test.ts'));
    const lock = composeDescription({ kind: 'commit', style: 'conventional', files: [{ ...testsOnly[0]!, path: 'package-lock.json' }], evidence: PASSED });
    assert.ok(lock.startsWith('chore(deps): 更新 package-lock.json'));
    assert.equal(composeDescription({ kind: 'commit', style: 'conventional', files: [], evidence: PASSED }), '（没有改动）\n\n改动 0 个文件，+0 −0\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-REV-07、05：PR 描述里“验证”一节只写证据里真有的事', () => {
  const file: ParsedFile = { path: 'src/a.ts', oldPath: null, kind: 'modified', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 12, deletions: 3 };
  const missing: Evidence = { ...PASSED, status: 'missing', checks: [], boundCheckpointId: null };

  const verified = composeDescription({ kind: 'pull-request', style: 'conventional', title: '给 a 加东西', summary: '加了一个功能。', files: [file], evidence: PASSED, branch: 'feature', baseBranch: 'main', riskFlags: [{ kind: 'lockfile', message: '改动了锁文件 x：请确认。' }], unresolvedAnnotations: 2 });
  assert.equal(
    verified,
    [
      '## feature → main：给 a 加东西',
      '',
      '## 改了什么',
      '加了一个功能。',
      '',
      '```',
      '改动 1 个文件，+12 −3',
      'src/a.ts （+12 −3）',
      '```',
      '',
      '## 验证',
      '验证通过 · 12.3 秒',
      '- verify：npm test（通过，12.3 秒）',
      '',
      '## 需要留意',
      '- 改动了锁文件 x：请确认。',
      '',
      '## 批注',
      '还有 2 条审阅批注没有处理。',
      '',
    ].join('\n'),
  );

  // 没有验证证据：如实写，不写成已通过。
  const unverified = composeDescription({ kind: 'pull-request', style: 'plain', files: [file], evidence: missing });
  assert.match(unverified, /## 验证\n无验证证据：项目没有声明验证命令\n$/);
  assert.ok(!unverified.includes('通过'));
  assert.ok(!unverified.includes('## 需要留意'));
  assert.ok(unverified.includes('## 改了什么\n（还没有写概述）'));

  const failed: Evidence = { ...PASSED, status: 'failed', checks: [{ name: 'verify', command: 'npm test', status: 'failed', durationMs: 3_000, summary: '失败' }] };
  assert.match(composeDescription({ kind: 'pull-request', style: 'plain', files: [file], evidence: failed }), /## 验证\n验证失败\n- verify：npm test（失败，3\.0 秒）\n$/);
  const expired: Evidence = { ...PASSED, status: 'expired', expiredAt: 2 };
  assert.match(composeDescription({ kind: 'pull-request', style: 'plain', files: [file], evidence: expired }), /## 验证\n证据已过期：验证之后工作区又有改动，需要重新验证\n/);
});

test('FR-REV-07：重命名、删除、二进制的文件在描述里写得出来；文件很多时只列前 20 个', () => {
  const many: ParsedFile[] = Array.from({ length: 25 }, (_, index) => ({ path: `src/file${index}.ts`, oldPath: null, kind: 'modified' as const, isBinary: false, oldMode: null, newMode: null, hunks: [], additions: index, deletions: 0 }));
  const files: ParsedFile[] = [
    ...many,
    { path: 'new/name.ts', oldPath: 'old/name.ts', kind: 'renamed', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 0, deletions: 0 },
    { path: 'gone.ts', oldPath: null, kind: 'deleted', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 0, deletions: 9 },
    { path: 'added.ts', oldPath: null, kind: 'added', isBinary: false, oldMode: null, newMode: null, hunks: [], additions: 4, deletions: 0 },
    { path: 'img/logo.png', oldPath: null, kind: 'modified', isBinary: true, oldMode: null, newMode: null, hunks: [], additions: 0, deletions: 0 },
  ];
  const text = composeDescription({ kind: 'commit', style: 'plain', files, evidence: PASSED });
  assert.match(text, /改动 29 个文件，\+\d+ −9\n/);
  assert.match(text, /old\/name\.ts → new\/name\.ts （无文本改动）/);
  assert.match(text, /删除 gone\.ts （\+0 −9）/);
  assert.match(text, /新增 added\.ts （\+4 −0）/);
  assert.match(text, /src\/file0\.ts （无文本改动）/);
  assert.ok(!text.includes('img/logo.png'))
  assert.match(text, /……另有 9 个文件\n$/);
  // 源码排在前，二进制排在后，所以 20 个里列到的都是源码。
  assert.ok(!text.includes('img/logo.png'));
});

test('FR-REV-09 重命名前的敏感路径、锁文件和迁移目录不会漏掉，重叠路径去重', () => {
  const files = ['配置/.env.local', 'yarn.lock', 'db/migrate/a.sql'].map((oldPath, index) =>
    ({ path: 'other/' + index, oldPath, additions: 0, deletions: 0 }));
  const flags = detectRiskFlags(files, { overlapPaths: ['yarn.lock', 'yarn.lock', 'unrelated'] });
  assert.deepEqual(flags.map(f => f.kind), ['sensitivePath', 'lockfile', 'migration', 'overlap']);
  assert.equal(flags.at(-1)?.message.match(/yarn.lock/g)?.length, 1);
});

test('FR-REV-04 中文、带空格路径和同名文件的说明对照，重命名前的路径仍有效', () => {
  const files = ['src/index.ts', 'test/index.ts', '目录/有 空格.ts', '文档/说明.md', 'next.ts', 'yarn.lock'].map(path => ({
    path, oldPath: path === 'next.ts' ? 'old.ts' : null, additions: 2, deletions: 0, isBinary: false,
  }));
  const result = summarizeChanges(files, '更新 index.ts 和「目录/有 空格.ts」，文档/说明.md，调整 old.ts:12。');
  assert.deepEqual(result.unmentioned, ['src/index.ts', 'test/index.ts']);
  const unmatched = summarizeChanges(files, 'src/index.ts').unmentioned;
  assert.ok(unmatched.includes('test/index.ts'));
  assert.ok(!unmatched.includes('src/index.ts'));
  assert.equal(result.categories.mechanical, 1);
});
