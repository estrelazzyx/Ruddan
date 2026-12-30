/**
 * 与 @marina/git-core 的接缝测试：git-core 给出的 diff 文本和它自己的文件清单，
 * 经 review-core 解析后必须是同一批文件、同样的增删行数。两边任何一边改了格式，这里会先响。
 *
 * 这里用相对路径引用 git-core 的源码（只在测试里），这样不依赖根目录的包链接。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repo } from '../../git-core/src/index.ts';
import { parseUnifiedDiff } from './diff.ts';
import { assembleChangePackage } from './package.ts';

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

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV, stdio: 'ignore' });
}

test('FR-REV-01：git-core 的文件清单与从它的 diff 文本解析出来的清单一致，变更包由此组装', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'marina-seam-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'keep.txt'), 'keep\n');
    writeFileSync(join(dir, '旧名字.md'), '# 标题\n正文\n');
    writeFileSync(join(dir, 'gone.txt'), 'bye\n');
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 0, 255]));
    writeFileSync(join(dir, 'app.ts'), 'const a = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'checkout', '-q', '-b', 'feature');
    renameSync(join(dir, '旧名字.md'), join(dir, '新名字.md'));
    writeFileSync(join(dir, '新名字.md'), '# 标题\n正文\n新增一行\n');
    rmSync(join(dir, 'gone.txt'));
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([9, 9, 9, 0, 0, 255]));
    writeFileSync(join(dir, 'app.ts'), 'const a = 2;\n');
    writeFileSync(join(dir, '新建 的文件.txt'), 'hello\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'change');
    // 工作目录里还有一处未提交的改动。
    writeFileSync(join(dir, 'keep.txt'), 'keep\nuncommitted\n');

    const repo = await Repo.open(dir);
    for (const options of [{ base: 'main', sinceMergeBase: true }, {}]) {
      const diff = await repo.diff(options);
      const parsed = parseUnifiedDiff(diff.text);
      const fromText = parsed.map((file) => [file.path, file.oldPath, file.kind, file.additions, file.deletions, file.isBinary]);
      const fromGit = diff.files.map((file) => [file.path, file.oldPath ?? null, file.status, file.additions, file.deletions, file.isBinary]);
      assert.deepEqual(fromText, fromGit);
      // 相对基准分支：五个已提交的改动，加上工作目录里未提交的 keep.txt。
      assert.equal(parsed.length, options.base ? 6 : 1);

      const pkg = assembleChangePackage({ threadId: 't1', source: options.base ? 'branch' : 'uncommitted', diffText: diff.text, evidence: { status: 'missing', checks: [], boundCheckpointId: null, generatedAt: 0, expiredAt: null }, annotations: [], pr: null });
      assert.equal(pkg.diff.length, diff.files.length);
      assert.equal(pkg.additions, diff.files.reduce((sum, file) => sum + file.additions, 0));
      assert.equal(pkg.deletions, diff.files.reduce((sum, file) => sum + file.deletions, 0));
      // 契约里的状态只有四种；复制按新增算，这里没有复制，所以逐项相同。
      assert.deepEqual(pkg.diff.map((file) => file.status), diff.files.map((file) => file.status));
    }

    // 中文文件名：git 把它转义成八进制，解析后应还原成原文。
    const branch = await repo.diff({ base: 'main', sinceMergeBase: true });
    const renamed = parseUnifiedDiff(branch.text).find((file) => file.kind === 'renamed');
    assert.equal(renamed?.path, '新名字.md');
    assert.equal(renamed?.oldPath, '旧名字.md');
    assert.ok(parseUnifiedDiff(branch.text).some((file) => file.path === '新建 的文件.txt'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
