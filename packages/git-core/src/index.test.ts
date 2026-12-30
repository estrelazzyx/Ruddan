import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GitError, Repo, detectForge, git, gitEnv, parseDiffFiles, redact } from './index.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'marina-git-test-'));
}

/** 直接用 git 造一个仓库（测试里的准备步骤不经过被测的封装）。 */
function plain(args: string[], cwd: string): void {
  execFileSync('git', ['-c', 'user.name=Ruddan Test', '-c', 'user.email=marina@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    stdio: 'ignore',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function makeRepo(): { dir: string; repo: Repo } {
  const dir = tempDir();
  plain(['init', '-b', 'main', dir], dir);
  plain(['config', 'user.name', 'Ruddan Test'], dir);
  plain(['config', 'user.email', 'marina@example.invalid'], dir);
  plain(['config', 'commit.gpgsign', 'false'], dir);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  writeFileSync(join(dir, 'b.txt'), 'keep\n');
  plain(['add', '.'], dir);
  plain(['commit', '-m', 'initial'], dir);
  return { dir, repo: new Repo(dir) };
}

function makeBare(): string {
  const dir = join(tempDir(), 'remote.git');
  // 目录还不存在，所以工作目录用临时的上一级。
  plain(['init', '--bare', '-b', 'main', dir], tmpdir());
  return dir;
}

test('FR-GIT-01 打开仓库：工作目录在子目录里也能认出仓库的根；不是仓库就报错', async () => {
  const { dir, repo } = makeRepo();
  try {
    mkdirSync(join(dir, 'nested', 'deeper'), { recursive: true });
    const opened = await Repo.open(join(dir, 'nested', 'deeper'));
    // git 报告的是真实路径（macOS 上 /var 是 /private/var 的链接）。
    assert.equal(opened.root, realpathSync(repo.root));
    assert.equal(await opened.currentBranch(), 'main');
    // 非法的调用也是“被拒绝的 Promise”，不会同步抛出。
    await assert.rejects(git(['credential', 'fill'], { cwd: repo.root }), (error: unknown) => error instanceof GitError && error.code === 'unsafe-argument');
    await assert.rejects(Repo.open(tmpdir()), (error: unknown) => error instanceof GitError && error.code === 'not-a-repository');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-GIT-01 状态：分支、领先与落后、各类改动、重命名的原路径', async () => {
  const { dir, repo } = makeRepo();
  const bare = makeBare();
  try {
    plain(['remote', 'add', 'origin', bare], dir);
    plain(['push', '--set-upstream', 'origin', 'main'], dir);

    // 提交一次：领先远端 1 个提交。
    writeFileSync(join(dir, 'gone.txt'), 'bye\n');
    plain(['add', 'gone.txt'], dir);
    plain(['commit', '-m', 'add gone'], dir);
    // 之后的各种改动：工作目录里修改、未跟踪、删除、暂存的重命名。
    rmSync(join(dir, 'gone.txt'));
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n');
    writeFileSync(join(dir, 'new.txt'), 'fresh\n');
    plain(['mv', 'b.txt', 'renamed.txt'], dir);

    const status = await repo.status();
    assert.equal(status.branch, 'main');
    assert.equal(status.upstream, 'origin/main');
    assert.equal(status.ahead, 1);
    assert.equal(status.behind, 0);
    assert.equal(status.clean, false);
    const byPath = Object.fromEntries(status.files.map((file) => [file.path, file]));
    assert.equal(byPath['a.txt']?.workTree, 'M');
    assert.equal(byPath['new.txt']?.index, '?');
    assert.equal(byPath['renamed.txt']?.index, 'R');
    assert.equal(byPath['renamed.txt']?.oldPath, 'b.txt');
    assert.equal(byPath['gone.txt']?.workTree, 'D');
    assert.equal(await repo.currentBranch(), 'main');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  }
});

test('FR-REV-01 diff 的几种来源：未提交、已暂存、相对基准分支、最近提交、只加行的修改不会被当成新增', async () => {
  const { dir, repo } = makeRepo();
  try {
    // main 上再提交一次，作为基准。
    writeFileSync(join(dir, 'a.txt'), 'one\nbase\n');
    plain(['add', '.'], dir);
    plain(['commit', '-m', 'base'], dir);
    const base = (await repo.head()) ?? '';

    // 新分支：修改（只加行）、新增、删除、重命名、二进制。
    await repo.createBranch('feature');
    writeFileSync(join(dir, 'a.txt'), 'one\nbase\nmore\n');
    writeFileSync(join(dir, 'added.txt'), 'brand new\n');
    plain(['mv', 'b.txt', 'c.txt'], dir);
    // 不再改动 c.txt 的内容：改得太多 git 就不认为它是重命名了（相似度要过半）。
    writeFileSync(join(dir, 'gone.txt'), 'to be deleted\n');
    plain(['add', 'gone.txt'], dir);
    plain(['commit', '-m', 'add gone'], dir);
    rmSync(join(dir, 'gone.txt'));
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    plain(['add', '-A'], dir);

    // 那次提交带上了重命名和 gone.txt。未提交改动 = 相对最近一次提交：
    // a.txt 修改、added.txt 新增、gone.txt 被删除、blob.bin 新增。
    const uncommitted = await repo.diff();
    const file = (path: string) => uncommitted.files.find((item) => item.path === path);
    assert.equal(uncommitted.files.length, 4, uncommitted.files.map((f) => f.path).join(','));
    assert.equal(file('a.txt')?.status, 'modified');
    assert.deepEqual([file('a.txt')?.additions, file('a.txt')?.deletions], [1, 0]);
    assert.equal(file('added.txt')?.status, 'added');
    assert.equal(file('added.txt')?.additions, 1);
    assert.equal(file('gone.txt')?.status, 'deleted');
    assert.equal(file('blob.bin')?.isBinary, true);
    assert.match(uncommitted.text, /^\+\+\+ b\/added\.txt$/m);

    // 全部改动都已暂存：只看暂存区，与“未提交改动”一致。空 diff 说明范围选错了。
    const staged = await repo.diff({ staged: true });
    assert.equal(staged.files.length, 4);

    await repo.commit('feature work', { all: true });
    // 提交之后再改一点：未提交的只剩这一处。
    writeFileSync(join(dir, 'a.txt'), 'one\nbase\nmore\neven more\n');
    assert.deepEqual((await repo.diff()).files.map((f) => f.path), ['a.txt']);

    const sinceBase = await repo.diff({ base: 'main', sinceMergeBase: true });
    assert.deepEqual(sinceBase.files.map((f) => f.path).sort(), ['added.txt', 'a.txt', 'blob.bin', 'c.txt'].sort(), '相对基准分支：这条分支带来的全部改动，不含两边都没有的 gone.txt');
    assert.equal(sinceBase.files.find((f) => f.path === 'c.txt')?.status, 'renamed');
    assert.equal(sinceBase.files.find((f) => f.path === 'c.txt')?.oldPath, 'b.txt');

    const between = await repo.diff({ base, head: (await repo.head()) ?? '' });
    // 两个提交之间：a.txt、added.txt、b.txt→c.txt 的重命名、blob.bin。gone.txt 加了又删，净变化为零。
    assert.deepEqual(between.files.map((f) => f.path).sort(), ['added.txt', 'a.txt', 'blob.bin', 'c.txt'].sort(), '两个提交之间的改动');

    const onlyOne = await repo.diff({ paths: ['a.txt'] });
    assert.deepEqual(onlyOne.files.map((f) => f.path), ['a.txt'], '只看指定路径');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-GIT-01 提交、建分支、推送：用仓库自己的身份与钩子，一路走到远端', async () => {
  const { dir, repo } = makeRepo();
  const bare = makeBare();
  try {
    plain(['remote', 'add', 'origin', bare], dir);
    // 钩子必须被执行：在提交前留下一个标记文件。标记放在仓库外面，免得它自己弄脏工作目录。
    const marker = join(tempDir(), 'hook-ran');
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);

    await repo.createBranch('feature');
    writeFileSync(join(dir, 'a.txt'), 'changed\n');
    await repo.stage(['a.txt']);
    const commit = await repo.commit('change a');
    assert.equal(commit, await repo.head());
    assert.ok(existsSync(marker), '钩子确实执行了，没有被跳过');
    assert.ok((await repo.status()).clean);

    await repo.push();
    // 远端确实有了这个分支：从裸仓库克隆出来核对。
    const clone = join(tempDir(), 'clone');
    plain(['clone', '--branch', 'feature', bare, clone], tmpdir());
    assert.equal(readFileSync(join(clone, 'a.txt'), 'utf8'), 'changed\n');
    assert.equal((await repo.status()).upstream, 'origin/feature');
    assert.equal((await repo.status()).ahead, 0);

    const branches = await repo.listBranches();
    assert.ok(branches.some((b) => b.name === 'feature' && b.current && !b.remote));
    assert.ok(branches.some((b) => b.name === 'origin/feature' && b.remote), branches.map((b) => b.name).join(','));
    rmSync(clone, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  }
});

test('安全底线：绝不强推，不删远端分支，不跳过钩子，不丢弃本地改动', async () => {
  const { dir, repo } = makeRepo();
  try {
    const rejected = async (args: string[]) =>
      assert.rejects(git(args, { cwd: repo.root }), (error: unknown) => error instanceof GitError && error.code === 'unsafe-argument');
    await rejected(['push', '--force', 'origin', 'main']);
    await rejected(['push', '-f', 'origin', 'main']);
    await rejected(['push', '--force-with-lease', 'origin', 'main']);
    await rejected(['push', 'origin', '+main']);
    await rejected(['push', '--delete', 'origin', 'main']);
    await rejected(['push', '--mirror', 'origin']);
    await rejected(['push', '--prune', 'origin']);
    await rejected(['commit', '-n', '-m', 'x']);
    await rejected(['commit', '--no-verify', '-m', 'x']);
    await rejected(['checkout', '--force', 'main']);
    await rejected(['switch', '-C', 'main']);
    await rejected(['branch', '-D', 'main']);
    await rejected(['branch', '-M', 'main', 'other']);
    await rejected(['-c', 'core.hooksPath=', 'status']);
    await rejected(['--git-dir', '/tmp/x', 'status']);
    await rejected(['push', '--exec', 'sh', 'origin']);
    // 钩子失败时提交必须失败，而不是被绕过。
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    writeFileSync(join(dir, 'a.txt'), 'blocked\n');
    await repo.stage(['a.txt']);
    await assert.rejects(repo.commit('must fail'), (error: unknown) => error instanceof GitError && error.code === 'git-failed');
    assert.notEqual(await repo.head(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-GIT-03 不执行凭据类命令：白名单之外的子命令一律拒绝', async () => {
  const { dir, repo } = makeRepo();
  try {
    for (const command of ['credential', 'credential-osxkeychain', 'config', 'reset', 'clean', 'stash', 'reflog', 'remote-ext']) {
      await assert.rejects(git([command, 'fill'], { cwd: repo.root }), (error: unknown) => error instanceof GitError && error.code === 'unsafe-argument' && /不允许执行/.test(error.message), command);
    }
    // 白名单里的照常可用。
    assert.equal((await repo.currentBranch()), 'main');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-GIT-03 路径限制在仓库内，并且总在 -- 之后：外面的路径被拒绝，像选项的文件名也不会被当成选项', async () => {
  const { dir, repo } = makeRepo();
  try {
    await assert.rejects(repo.stage(['../outside.txt']), (error: unknown) => error instanceof GitError && error.code === 'outside-repository');
    await assert.rejects(repo.stage([tmpdir()]), (error: unknown) => error instanceof GitError && error.code === 'outside-repository');
    await assert.rejects(repo.diff({ paths: ['../../etc/passwd'] }), (error: unknown) => error instanceof GitError && error.code === 'outside-repository');
    // 文件名长得像选项。
    writeFileSync(join(dir, '-rf'), 'tricky\n');
    await repo.stage(['-rf']);
    assert.equal((await repo.status()).files[0]?.path, '-rf');
    assert.equal((await repo.status()).files[0]?.index, 'A');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-GIT-03 环境变量：只放行必要的几个，永不等在凭据提示上', () => {
  const env = gitEnv({
    PATH: '/usr/bin', HOME: '/users/someone', GH_TOKEN: 'ghp_' + 'x'.repeat(36), MY_SECRET: 's3cret', DISPLAY: ':0', SSH_ASKPASS: '/tmp/ask',
  });
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/users/someone');
  assert.equal('GH_TOKEN' in env, false, '令牌不交给子进程');
  assert.equal('MY_SECRET' in env, false);
  assert.equal('SSH_ASKPASS' in env, false);
  assert.equal('DISPLAY' in env, false);
});

test('FR-GIT-03 抹掉凭据：地址里的用户名口令、常见令牌', () => {
  assert.equal(redact("fatal: unable to access 'https://alice:ghp_secretvalue@github.com/o/r.git/'"), "fatal: unable to access 'https://***@github.com/o/r.git/'");
  assert.equal(redact('token ghp_abcdefghijklmnopqrstuvwxyz123456 leaked'), 'token [已抹掉的令牌] leaked');
  assert.equal(redact('gitlab glpat-abcdefghijklmnop and sk-abcdefghijklmnop'), 'gitlab [已抹掉的令牌] and [已抹掉的令牌]');
  assert.equal(redact('ssh://git@gitlab.com/o/r.git'), 'ssh://git@gitlab.com/o/r.git');
  assert.equal(redact('https://ghp_secretvalue@github.com/o/r.git'), 'https://***@github.com/o/r.git');
  assert.equal(redact('nothing secret here'), 'nothing secret here');
});

test('FR-GIT-02 识别托管平台：GitHub、GitLab、Gitee；HTTPS 与 SSH；自建实例；地址里的凭据不带出来', () => {
  const cases: Array<[string, string, string, string, string]> = [
    ['https://github.com/owner/repo.git', 'github', 'github.com', 'owner', 'https://github.com/owner/repo'],
    ['git@github.com:owner/repo.git', 'github', 'github.com', 'owner', 'https://github.com/owner/repo'],
    ['https://user:ghp_secretvalue@github.com/owner/repo', 'github', 'github.com', 'owner', 'https://github.com/owner/repo'],
    ['https://gitlab.com/group/sub/repo.git/', 'gitlab', 'gitlab.com', 'group/sub', 'https://gitlab.com/group/sub/repo'],
    ['ssh://git@gitlab.example.com:2222/team/repo.git', 'other', 'gitlab.example.com', 'team', 'https://gitlab.example.com/team/repo'],
    ['https://gitee.com/owner/repo.git', 'gitee', 'gitee.com', 'owner', 'https://gitee.com/owner/repo'],
    ['git@bitbucket.org:owner/repo.git', 'bitbucket', 'bitbucket.org', 'owner', 'https://bitbucket.org/owner/repo'],
    ['https://dev.azure.com/org/project/_git/repo', 'azure-devops', 'dev.azure.com', 'org/project/_git', ''],
    ['not a url', 'other', '', '', ''],
  ];
  for (const [input, kind, host, owner, webUrl] of cases) {
    const forge = detectForge(input);
    assert.deepEqual([forge.kind, forge.host, forge.owner, forge.webUrl], [kind, host, owner, webUrl], input);
    assert.ok(!JSON.stringify(forge).includes('secretvalue'), input);
  }
});

test('FR-GIT-02 远端列表：地址里的凭据不出现', async () => {
  const dir = tempDir();
  try {
    plain(['init', '-b', 'main', dir], dir);
    plain(['remote', 'add', 'origin', 'https://alice:ghp_secretvalue@github.com/owner/repo.git'], dir);
    plain(['remote', 'add', 'upstream', 'git@gitlab.com:group/repo.git'], dir);
    const remotes = await new Repo(dir).remotes();
    assert.deepEqual(remotes.map((r) => [r.name, r.fetchUrl]), [
      ['origin', 'https://github.com/owner/repo'],
      ['upstream', 'https://gitlab.com/group/repo'],
    ]);
    assert.ok(!JSON.stringify(remotes).includes('secretvalue'));
    assert.equal(remotes[0]?.forge.kind, 'github');
    assert.equal(remotes[1]?.forge.kind, 'gitlab');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('超时与输出上限：卡住或刷屏的命令会被掐掉，并给出明确的原因', async () => {
  const dir = tempDir();
  try {
    const slow = join(dir, 'slow-git');
    writeFileSync(slow, '#!/bin/sh\nsleep 30\n');
    chmodSync(slow, 0o755);
    const noisy = join(dir, 'noisy-git');
    writeFileSync(noisy, '#!/bin/sh\nhead -c 200000 /dev/zero | tr "\\0" x\n');
    chmodSync(noisy, 0o755);

    const started = Date.now();
    await assert.rejects(git(['status'], { cwd: dir, gitPath: slow, timeoutMs: 300 }), (error: unknown) => error instanceof GitError && error.code === 'git-timeout');
    assert.ok(Date.now() - started < 5000, '没有等到命令自己结束');

    await assert.rejects(git(['status'], { cwd: dir, gitPath: noisy, maxOutputBytes: 1000 }), (error: unknown) => error instanceof GitError && error.code === 'output-too-large');

    await assert.rejects(git(['status'], { cwd: dir, gitPath: join(dir, 'no-such-git') }), (error: unknown) => error instanceof GitError && error.code === 'git-missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git 实际拿到的环境：GIT_TERMINAL_PROMPT=0，没有无关的变量', async () => {
  const dir = tempDir();
  try {
    const probe = join(dir, 'probe-git');
    writeFileSync(probe, '#!/bin/sh\nprintf "%s=%s\\n" GIT_TERMINAL_PROMPT "$GIT_TERMINAL_PROMPT" MY_SECRET "$MY_SECRET"\nprintf "%s\\n" "$1"\n');
    chmodSync(probe, 0o755);
    const result = await git(['status'], { cwd: dir, gitPath: probe, env: { ...process.env, MY_SECRET: 's3cret' } });
    assert.match(result.stdout, /GIT_TERMINAL_PROMPT=0/);
    assert.match(result.stdout, /MY_SECRET=$/m);
    assert.match(result.stdout, /--no-pager/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('解析 diff 的文件清单：重命名（-z 模式下先旧路径、后新路径）、只加行的修改、二进制', () => {
  // 下面是 git 2.x 的真实输出格式（实测）。
  const numstat = '1\t0\ta.txt\0' + '3\t0\t\0old.txt\0new.txt\0' + '-\t-\tblob.bin\0' + '0\t2\tgone.txt\0';
  const nameStatus = 'M\0a.txt\0' + 'R087\0old.txt\0new.txt\0' + 'A\0blob.bin\0' + 'D\0gone.txt\0';
  const files = parseDiffFiles(numstat, nameStatus);
  assert.deepEqual(files, [
    { path: 'a.txt', oldPath: undefined, status: 'modified', additions: 1, deletions: 0, isBinary: false },
    { path: 'new.txt', oldPath: 'old.txt', status: 'renamed', additions: 3, deletions: 0, isBinary: false },
    { path: 'blob.bin', oldPath: undefined, status: 'added', additions: 0, deletions: 0, isBinary: true },
    { path: 'gone.txt', oldPath: undefined, status: 'deleted', additions: 0, deletions: 2, isBinary: false },
  ]);
});

test('FR-REV-09 审查的工作树查询只允许固定参数的只读列表', async () => {
  const cwd = tempDir();
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    assert.match((await git(['worktree', 'list', '--porcelain', '-z'], { cwd, reviewRead: true })).stdout, /^worktree /);
    for (const args of [['worktree', 'prune'], ['worktree', 'list', '--porcelain', '-z', '--verbose'], ['worktree', 'add', 'out']]) {
      await assert.rejects(git(args, { cwd, reviewRead: true }), { code: 'unsafe-argument' });
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
