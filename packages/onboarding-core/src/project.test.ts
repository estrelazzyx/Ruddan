import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ProjectError, cloneProject, deriveCloneName, openProject, validateRemote } from './project.ts';
import type { CloneOptions } from './project.ts';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
}

/** 建一个本地仓库当作克隆来源。里面带一条会留下痕迹的安装命令：克隆不得执行它。 */
function origin(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'marina-project-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, 'marina.json'), JSON.stringify({ install: 'touch installed-marker' }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'branch', 'feature');
  return { base, repo };
}

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof ProjectError ? error.code : 'other';
  }
}

async function outcomeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'none';
  } catch (error) {
    return error instanceof ProjectError ? error.code : `other:${String(error)}`;
  }
}

test('FR-INS-03 打开项目：返回真实路径，报告有没有 marina.json', async (t) => {
  const { repo, base } = origin(t);
  const opened = await openProject(repo);
  assert.equal(opened.path, realpathSync.native(repo));
  assert.equal(opened.name, 'repo');
  assert.equal(opened.hasMarinaConfig, true);
  // 经过符号链接打开，得到的是真实路径。
  const link = join(base, 'link-to-repo');
  symlinkSync(repo, link, 'dir');
  assert.equal((await openProject(link)).path, opened.path);
  // 没有 marina.json 的目录。
  mkdirSync(join(base, 'plain'));
  assert.equal((await openProject(join(base, 'plain'))).hasMarinaConfig, false);
  writeFileSync(join(base, 'a-file'), 'x');
  assert.equal(await outcomeOf(() => openProject(join(base, 'a-file'))), 'E_NOT_A_DIRECTORY');
  assert.equal(await outcomeOf(() => openProject(join(base, 'missing'))), 'E_NOT_A_DIRECTORY');
});

test('FR-INS-03 FR-SEC-03 仓库地址的准入：挡选项注入、传输助手、写在地址里的账号或令牌', () => {
  for (const remote of [
    'https://github.com/owner/repo.git',
    'ssh://git@github.com/owner/repo.git',
    'git://git@github.com/owner/repo.git',
    'git@github.com:owner/repo.git',
    '/local/path/to/repo',
    '../relative/repo',
  ]) {
    assert.equal(outcome(() => validateRemote(remote)), 'none', remote);
  }
  for (const [remote, code] of [
    ['--upload-pack=touch /tmp/pwned', 'E_BAD_REMOTE'],
    ['ext::sh -c touch% /tmp/pwned', 'E_BAD_REMOTE'],
    ['file::/etc', 'E_BAD_REMOTE'],
    ['https://user:token@github.com/owner/repo.git', 'E_BAD_REMOTE'],
    ['https://user@github.com/owner/repo.git', 'E_BAD_REMOTE'],
    ['https://ghp_tokensecret@github.com/owner/repo.git', 'E_BAD_REMOTE'],
    ['ssh://git:secretpass@github.com/owner/repo.git', 'E_BAD_REMOTE'],
    ['', 'E_BAD_REMOTE'],
    ['  ', 'E_BAD_REMOTE'],
    ['https://host/repo name', 'E_BAD_REMOTE'],
  ] as const) {
    assert.equal(outcome(() => validateRemote(remote)), code, remote);
  }
  assert.equal(existsSync('/tmp/pwned'), false);
});

test('FR-INS-03 从地址推断目录名；推不出来就报错', () => {
  assert.equal(deriveCloneName('https://github.com/owner/repo.git'), 'repo');
  assert.equal(deriveCloneName('https://github.com/owner/repo/'), 'repo');
  assert.equal(deriveCloneName('git@github.com:owner/repo.git'), 'repo');
  assert.equal(deriveCloneName('/local/my-project.v2'), 'my-project.v2');
  assert.equal(deriveCloneName('/工作区/示例 项目.git'), '示例 项目');
  assert.equal(deriveCloneName('/Users/a/Cafe\u0301.git'), 'Cafe\u0301');
  // 和 git 自己的推断一致：没有仓库名时取最后一段。
  assert.equal(deriveCloneName('https://github.com/owner/'), 'owner');
  for (const remote of ['-evil', 'https://host/..', '', '/local/.hidden', 'x/y/..', '/local/demo.', '/local/demo\u202e']) {
    assert.equal(outcome(() => deriveCloneName(remote)), 'E_BAD_NAME', remote);
  }
});

test('FR-INS-03 克隆：只用参数数组调用 git，不执行项目里的任何命令', async (t) => {
  const { base, repo } = origin(t);
  const lines: string[] = [];
  const opened = await cloneProject({
    remote: repo,
    parentDir: join(base, 'dest'),
    onProgress: (line) => lines.push(line),
  });
  assert.equal(opened.name, 'repo');
  assert.equal(opened.path, join(realpathSync.native(join(base, 'dest')), 'repo'));
  assert.equal(opened.hasMarinaConfig, true);
  assert.equal(readFileSync(join(opened.path, 'README.md'), 'utf8'), '# demo\n');
  assert.equal(existsSync(join(opened.path, 'installed-marker')), false);
  assert.ok(lines.some((line) => /Cloning into/.test(line)), lines.join('\n'));
});

test('FR-INS-03 克隆：可以指定目录名和分支；目标已存在就拒绝', async (t) => {
  const { base, repo } = origin(t);
  const parent = join(base, 'dest');
  const named = await cloneProject({ remote: repo, parentDir: parent, name: 'my-copy', ref: 'feature' });
  assert.equal(named.name, 'my-copy');
  assert.equal(
    execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: named.path }).toString().trim(),
    'feature',
  );
  // 目标目录已经存在：不覆盖，也不动里面的东西。
  writeFileSync(join(parent, 'my-copy', 'keep.txt'), 'keep');
  assert.equal(
    await outcomeOf(() => cloneProject({ remote: repo, parentDir: parent, name: 'my-copy' })),
    'E_DESTINATION_EXISTS',
  );
  assert.equal(readFileSync(join(parent, 'my-copy', 'keep.txt'), 'utf8'), 'keep');
});

test('FR-INS-03 克隆：坏的输入在启动 git 之前就被拒绝', async (t) => {
  const { base, repo } = origin(t);
  const parent = join(base, 'dest');
  const clone = (options: Partial<CloneOptions> = {}) =>
    outcomeOf(() => cloneProject({ remote: repo, parentDir: parent, ...options }));
  assert.equal(await clone({ remote: '--upload-pack=touch /tmp/pwned' }), 'E_BAD_REMOTE');
  assert.equal(existsSync('/tmp/pwned'), false);
  assert.equal(await clone({ ref: '--upload-pack=touch /tmp/pwned' }), 'E_BAD_REF');
  assert.equal(await clone({ name: '-evil' }), 'E_BAD_NAME');
  assert.equal(await clone({ name: '..' }), 'E_BAD_NAME');
  assert.equal(await clone({ depth: 0 }), 'E_BAD_DEPTH');
  assert.equal(await clone({ depth: 1.5 }), 'E_BAD_DEPTH');
  assert.equal(existsSync(parent), false);
});

test('FR-INS-03 克隆：分支不存在时如实报告失败', async (t) => {
  const { base, repo } = origin(t);
  assert.equal(
    await outcomeOf(() => cloneProject({ remote: repo, parentDir: join(base, 'dest'), ref: 'no-such-branch' })),
    'E_CLONE_FAILED',
  );
});
