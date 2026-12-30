import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProjectConfig, type ProjectConfig } from './config.ts';
import { Workspace } from './index.ts';
import {
  DEFAULT_CLEANUP_POLICY,
  planWorktreeCleanup,
  type CreateWorktreeResult,
  type RunInstallResult,
  type WorktreeRecord,
} from './worktrees.ts';
import { git, makeRepo, openDb, scratch, status, write } from './test-helpers.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const read = (file: string): string => readFileSync(file, 'utf8');

interface Kit {
  dir: string;
  repo: string;
  db: ReturnType<typeof openDb>;
  ws: Workspace;
  cleanup(): void;
}

function setup(prefix = 'wt', installTimeoutMs?: number): Kit {
  const s = scratch(prefix);
  const repo = makeRepo(s.dir);
  const db = openDb(s.dir);
  const ws = new Workspace(db, {
    resolveProgram: async (program) => program,
    ...(installTimeoutMs === undefined ? {} : { installTimeoutMs }),
  });
  return { dir: s.dir, repo, db, ws, cleanup: () => void (db.close(), s.cleanup()) };
}

/** 项目当前的配置：写了 marina.json 就按它，没写就用默认值。 */
function configOf(repo: string): ProjectConfig {
  const loaded = loadProjectConfig(repo);
  assert.ok(loaded.ok, JSON.stringify(loaded));
  if (!loaded.ok) throw new Error('配置读不出来');
  return loaded.config;
}

function configWith(repo: string, value: unknown): ProjectConfig {
  writeFileSync(join(repo, 'marina.json'), JSON.stringify(value));
  return configOf(repo);
}

function create(t: Kit, threadId: string, config: ProjectConfig, title = '修复登录', allowHooks?: boolean): WorktreeRecord {
  const result: CreateWorktreeResult = t.ws.createWorktree({ threadId, repoRoot: t.repo, config, title, allowHooks });
  assert.ok(result.ok, JSON.stringify(result));
  return result.ok ? result.worktree : (undefined as never);
}

function failedCreate(t: Kit, config: ProjectConfig): Extract<CreateWorktreeResult, { ok: false }> {
  const result: CreateWorktreeResult = t.ws.createWorktree({ threadId: 't1', repoRoot: t.repo, config, title: 'x' });
  assert.equal(result.ok, false, JSON.stringify(result));
  return result as Extract<CreateWorktreeResult, { ok: false }>;
}

async function installFails(t: Kit, threadId: string): Promise<Extract<RunInstallResult, { ok: false }>> {
  const result = await t.ws.runInstall(threadId);
  assert.equal(result.ok, false, JSON.stringify(result));
  return result as Extract<RunInstallResult, { ok: false }>;
}

describe('工作树（FR-WS-01 到 04、08、11）', () => {
  it('FR-WS-01 给线程建独立的工作树：新分支、独立目录、放在项目外面；不需要安装时立即就绪', () => {
    const t = setup();
    try {
      const config = configOf(t.repo);
      const wt = create(t, 't1', config, '修复 登录 Bug！');
      assert.match(wt.branch, /^marina\/修复-登录-bug-[0-9a-f]{6}$/);
      assert.equal(dirname(wt.path), config.worktree.dir);
      assert.equal(read(join(wt.path, 'README.md')), 'hello\n');
      assert.equal(wt.baseRef, null);
      assert.equal(wt.baseCommit, git(t.repo, ['rev-parse', 'HEAD']).trim());
      assert.equal(wt.installStatus, 'not-needed');
      assert.equal(wt.ready, true);
      assert.equal(t.ws.isReady('t1'), true);
      assert.equal(t.ws.getWorktree('t1')?.id, wt.id);
      assert.equal(t.ws.listWorktrees({ projectRoot: t.repo }).length, 1);
      assert.equal(git(wt.path, ['rev-parse', 'HEAD']).trim(), wt.baseCommit);
      assert.equal(status(t.repo), '', '项目自己的目录没被碰');
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-02 分支前缀与起点按配置来；起点找不到时如实报错，不建半成品', () => {
    const t = setup('wt-named');
    try {
      git(t.repo, ['branch', 'develop']);
      const config = configWith(t.repo, { worktree: { dir: '../wt', branchPrefix: 'task', from: 'develop' } });
      const wt = create(t, 't1', config, 'a');
      assert.match(wt.branch, /^task\/a-[0-9a-f]{6}$/);
      assert.equal(wt.baseRef, 'develop');
      assert.equal(git(t.repo, ['rev-parse', 'develop']).trim(), wt.baseCommit);

      const bad = configWith(t.repo, { worktree: { dir: '../wt', from: 'no-such-branch' } });
      assert.equal(failedCreate(t, bad).code, 'bad-start-point');
      assert.equal(t.ws.getWorktree('t2'), null);
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-11 共享目录用链接带进新工作树，被忽略的文件复制一份；项目里没有的如实记成跳过', () => {
    const t = setup('wt-share');
    try {
      write(join(t.repo, 'node_modules/dep/index.js'), 'dep\n');
      write(join(t.repo, '.env.local'), 'TOKEN=1\n');
      const config = configWith(t.repo, {
        install: ['/bin/echo', 'installing'],
        worktree: { dir: '../wt', shared: ['node_modules', 'missing-dir'], copyIgnored: ['.env.local', 'missing-file'] },
      });
      const result = t.ws.createWorktree({ threadId: 't1', repoRoot: t.repo, config, title: 'x' });
      assert.ok(result.ok, JSON.stringify(result));
      if (!result.ok) return;
      const wt = result.worktree;
      const link = join(wt.path, 'node_modules');
      assert.ok(lstatSync(link).isSymbolicLink(), '共享目录是一个链接');
      assert.equal(realpathSync(readlinkSync(link)), realpathSync(join(t.repo, 'node_modules')));
      assert.equal(read(join(wt.path, '.env.local')), 'TOKEN=1\n');
      const step = (name: string) => result.steps.find((item) => item.name === name);
      assert.deepEqual(step('node_modules'), { step: 'shared', name: 'node_modules', status: 'done', detail: '链接到项目里的同名目录' });
      assert.equal(step('missing-dir')?.status, 'skipped');
      assert.deepEqual(step('.env.local'), { step: 'copy', name: '.env.local', status: 'done', detail: null });
      assert.equal(step('missing-file')?.status, 'skipped');
      assert.equal(step('/bin/echo installing')?.status, 'pending-approval');
      assert.equal(wt.installStatus, 'pending-approval');
      assert.equal(wt.ready, false, 'FR-WS-11 安装结束前不启动智能体');
      assert.equal(t.ws.isReady('t1'), false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-11 复制有预算：条目数或字节数超了，就把建了一半的工作树撤掉', () => {
    for (const budget of [{ maxEntries: 2, maxBytes: 1_000_000 }, { maxEntries: 100, maxBytes: 1500 }]) {
      const t = setup('wt-budget');
      try {
        for (const i of [1, 2, 3]) write(join(t.repo, `big/${i}.bin`), 'x'.repeat(1000));
        const config = configWith(t.repo, { worktree: { dir: '../wt', setup: 'copy', shared: ['big'], budget } });
        const failed = failedCreate(t, config);
        assert.equal(failed.code, 'budget-exceeded', JSON.stringify(budget));
        assert.match(failed.message, /预算/);
        assert.deepEqual(readdirSync(config.worktree.dir), [], '半成品目录已撤掉');
        assert.equal(git(t.repo, ['branch', '--list', 'marina/*']).trim(), '', '半成品分支已撤掉');
        assert.equal(t.ws.getWorktree('t1'), null);
      } finally {
        t.cleanup();
      }
    }
  });

  it('经符号链接指到项目外面的“共享目录”不会被带进来', () => {
    const t = setup('wt-link');
    try {
      const outside = join(t.dir, 'outside');
      write(join(outside, 'secret.txt'), 's\n');
      symlinkSync(outside, join(t.repo, 'shared'));
      const config = configWith(t.repo, { worktree: { dir: '../wt', shared: ['shared'] } });
      const result = t.ws.createWorktree({ threadId: 't1', repoRoot: t.repo, config, title: 'x' });
      assert.ok(result.ok, JSON.stringify(result));
      if (!result.ok) return;
      const shared = result.steps.find((item) => item.name === 'shared');
      assert.equal(shared?.status, 'skipped');
      assert.match(shared?.detail ?? '', /项目外面/);
      assert.equal(existsSync(join(result.worktree.path, 'shared')), false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-08 创建工作树会触发 post-checkout hook 时，未经确认不创建；确认后 hook 如实运行', () => {
    const t = setup('wt-hook');
    try {
      const marker = join(t.dir, 'hook-ran');
      write(join(t.repo, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`);
      chmodSync(join(t.repo, '.git/hooks/post-checkout'), 0o755);
      const config = configOf(t.repo);

      const refused = failedCreate(t, config);
      assert.equal(refused.code, 'hook-needs-approval');
      assert.deepEqual(refused.hookFiles, [realpathSync(join(t.repo, '.git/hooks/post-checkout'))]);
      assert.equal(existsSync(marker), false, 'hook 没有运行');
      assert.equal(t.ws.getWorktree('t1'), null);
      assert.equal(git(t.repo, ['branch', '--list', 'marina/*']).trim(), '', '工作树没有建出来');

      create(t, 't1', config, 'x', true);
      assert.equal(existsSync(marker), true, '人确认之后 hook 照常运行，没有被跳过');
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-08、11 安装命令没经人批准不执行；批准后执行，跑完才算就绪', async () => {
    const t = setup('wt-install');
    try {
      const config = configWith(t.repo, { install: ['/bin/sh', '-c', 'echo installed > marker.txt'] });
      const wt = create(t, 't1', config);
      assert.equal(wt.ready, false);
      assert.equal(existsSync(join(wt.path, 'marker.txt')), false);

      const refused = await installFails(t, 't1');
      assert.equal(refused.code, 'not-approved');
      assert.equal(existsSync(join(wt.path, 'marker.txt')), false, '没有执行');
      assert.equal(t.ws.getWorktree('t1')?.installStatus, 'pending-approval');

      t.ws.approveCommand({ projectRoot: t.repo, kind: 'install', command: ['/bin/echo', 'something-else'] });
      assert.equal((await installFails(t, 't1')).code, 'not-approved', '批准的是别的文本，不管用');

      t.ws.approveCommand({ projectRoot: t.repo, kind: 'install', command: config.install ?? [], actor: 'local' });
      const ran = await t.ws.runInstall('t1');
      assert.ok(ran.ok, JSON.stringify(ran));
      assert.equal(read(join(wt.path, 'marker.txt')), 'installed\n');
      assert.equal(t.ws.getWorktree('t1')?.installStatus, 'done');
      assert.equal(t.ws.isReady('t1'), true, '安装结束后才就绪');

      const again = await t.ws.runInstall('t1');
      assert.ok(again.ok && again.skipped, JSON.stringify(again));
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-08 批准之后配置里的安装命令变了：新命令仍然要重新批准', async () => {
    const t = setup('wt-changed');
    try {
      const first = configWith(t.repo, { install: ['/bin/echo', 'one'] });
      create(t, 't1', first);
      t.ws.approveCommand({ projectRoot: t.repo, kind: 'install', command: ['/bin/echo', 'one'] });
      const second = configWith(t.repo, { install: ['/bin/echo', 'two'] });
      const refused = await installFails(t, 't1');
      assert.equal(refused.code, 'not-approved');
      assert.deepEqual(refused.command, second.install);
      assert.equal(t.ws.getWorktree('t1')?.installStatus, 'pending-approval');
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-11 安装失败或超时：工作树不算就绪，输出留给人看', async () => {
    const t = setup('wt-exit');
    try {
      const config = configWith(t.repo, { install: ['/bin/sh', '-c', 'echo boom >&2; exit 3'] });
      create(t, 't1', config);
      t.ws.approveCommand({ projectRoot: t.repo, kind: 'install', command: config.install ?? [] });
      const failed = await installFails(t, 't1');
      assert.equal(failed.code, 'exit');
      assert.match(failed.message, /退出码 3/);
      assert.match(failed.message, /boom/);
      assert.equal(t.ws.getWorktree('t1')?.installStatus, 'failed');
      assert.equal(t.ws.isReady('t1'), false);
    } finally {
      t.cleanup();
    }
    const slow = setup('wt-timeout', 200);
    try {
      const config = configWith(slow.repo, { install: ['/bin/sleep', '5'] });
      create(slow, 't1', config);
      slow.ws.approveCommand({ projectRoot: slow.repo, kind: 'install', command: config.install ?? [] });
      assert.equal((await installFails(slow, 't1')).code, 'timeout');
      assert.equal(slow.ws.getWorktree('t1')?.installStatus, 'failed');
    } finally {
      slow.cleanup();
    }
  });

  it('FR-WS-03 清理策略：默认询问；合并后自动删除；归档后保留满 N 天才删', () => {
    const day = 86_400_000;
    assert.equal(planWorktreeCleanup(DEFAULT_CLEANUP_POLICY, { archivedAt: 1 }, { merged: true, now: 1e9 }), 'ask');
    assert.equal(planWorktreeCleanup({ mode: 'autoOnMerge' }, { archivedAt: null }, { merged: true, now: 0 }), 'delete');
    assert.equal(planWorktreeCleanup({ mode: 'autoOnMerge' }, { archivedAt: 5 }, { merged: false, now: 1e9 }), 'keep');
    assert.equal(planWorktreeCleanup({ mode: 'keepFor', days: 7 }, { archivedAt: null }, { merged: false, now: 1e9 }), 'keep');
    assert.equal(planWorktreeCleanup({ mode: 'keepFor', days: 7 }, { archivedAt: 0 }, { merged: false, now: 7 * day - 1 }), 'keep');
    assert.equal(planWorktreeCleanup({ mode: 'keepFor', days: 7 }, { archivedAt: 0 }, { merged: false, now: 7 * day }), 'delete');
  });

  it('FR-WS-03 删除工作树之前，先把没存下的改动存成检查点；分支保留', async () => {
    const t = setup('wt-remove');
    try {
      const wt = create(t, 't1', configOf(t.repo));
      write(join(wt.path, 'wip.txt'), 'wip\n');
      t.ws.markArchived('t1');
      assert.notEqual(t.ws.getWorktree('t1')?.archivedAt, null, '归档时刻记下来了');

      const removed = await t.ws.removeWorktree('t1');
      assert.ok(removed.ok, JSON.stringify(removed));
      assert.equal(existsSync(wt.path), false);
      assert.ok(git(t.repo, ['branch', '--list', wt.branch]).includes(wt.branch), '分支保留');
      assert.equal(t.ws.getWorktree('t1'), null);

      const saved = t.ws.listCheckpoints('t1', t.repo);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]?.filesChanged, 1);
      assert.equal(git(t.repo, ['show', `${saved[0]?.commit ?? ''}:wip.txt`]), 'wip\n', '没存下的改动可以从检查点取回');

      const again = await t.ws.removeWorktree('t1');
      assert.ok(again.ok && again.alreadyRemoved, JSON.stringify(again));
      assert.equal((await t.ws.removeWorktree('nope')).ok, false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-04 一键清理已合并线程的工作树；没有自己提交的分支不算“已合并”，不动', async () => {
    const t = setup('wt-merged');
    try {
      const config = configOf(t.repo);
      const a = create(t, 't1', config, 'a');
      const b = create(t, 't2', config, 'b');
      // t1 的分支上有了提交并并进了 main；t2 的分支上什么都没有。
      git(a.path, ['commit', '-q', '--allow-empty', '-m', 'work']);
      git(t.repo, ['merge', '-q', '--ff-only', a.branch]);

      const merged = t.ws.getWorktree('t1');
      const untouched = t.ws.getWorktree('t2');
      assert.ok(merged !== null && untouched !== null);
      assert.equal(t.ws.isMerged(merged), true);
      assert.equal(t.ws.isMerged(untouched), false);

      const results = await t.ws.cleanupMerged(t.repo);
      assert.equal(results.length, 1);
      assert.equal(existsSync(a.path), false);
      assert.ok(existsSync(b.path));
      assert.ok(git(t.repo, ['branch', '--list', a.branch]).includes(a.branch), '分支保留');
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-04 占用统计不把链接出去的共享目录和仓库登记信息算进来；条目太多时如实标出', async () => {
    const t = setup('wt-usage');
    try {
      write(join(t.repo, 'node_modules/dep/index.js'), 'd'.repeat(5000));
      const config = configWith(t.repo, { worktree: { dir: '../wt', shared: ['node_modules'] } });
      const wt = create(t, 't1', config);
      write(join(wt.path, 'own.txt'), 'o'.repeat(300));
      const tracked = ['README.md', '.gitignore', 'src/a.js'].reduce((sum, name) => sum + statSync(join(t.repo, name)).size, 0);

      const usage = await t.ws.diskUsage(wt.path);
      assert.deepEqual(usage, { bytes: tracked + 300, entries: 6, truncated: false });

      const capped = await t.ws.diskUsage(wt.path, { maxEntries: 3 });
      assert.equal(capped.truncated, true);
      assert.equal(existsSync(join(t.dir, 'unused')), false);
      assert.deepEqual(await t.ws.diskUsage(join(t.dir, 'unused')), { bytes: 0, entries: 0, truncated: false });
      mkdirSync(join(wt.path, 'empty-dir'));
      assert.equal((await t.ws.diskUsage(wt.path)).entries, 7);
    } finally {
      t.cleanup();
    }
  });
});
