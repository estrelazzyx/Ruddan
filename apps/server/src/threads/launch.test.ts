import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Orchestrator } from '../orchestrator.ts';
import { Permissions } from '../permissions/index.ts';
import type { PermissionMode } from '@marina/contracts';
import { Store } from '../store.ts';
import { loadProjectConfig } from '../workspace/config.ts';
import { Workspace } from '../workspace/index.ts';
import { makeRepo, openDb, scratch } from '../workspace/test-helpers.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

interface Kit {
  dir: string;
  repo: string;
  db: ReturnType<typeof openDb>;
  store: Store;
  workspace: Workspace;
  permissions: Permissions;
  orchestrator: Orchestrator;
  cleanup(): void;
}

/**
 * 建线程这一步把几个模块接在一起：工作区决定“在哪跑”，权限模块决定“哪一档模式”，
 * 线程本身仍由内核的编排器建。这里用内核真实的 Store 与编排器验证它们接得上。
 */
function setup(): Kit {
  const s = scratch('launch');
  const repo = makeRepo(s.dir);
  writeFileSync(join(repo, 'marina.json'), JSON.stringify({ install: ['/bin/echo', 'installing'] }));
  const db = openDb(s.dir);
  const kit: Kit = {
    dir: s.dir,
    repo,
    db,
    store: null as unknown as Store,
    workspace: null as unknown as Workspace,
    permissions: null as unknown as Permissions,
    orchestrator: null as unknown as Orchestrator,
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  kit.store = new Store(db);
  kit.workspace = new Workspace(db, { resolveProgram: async (program) => program });
  kit.permissions = new Permissions(db);
  let issued = 0;
  kit.orchestrator = new Orchestrator({
    store: kit.store,
    hasDriver: (driverId) => driverId === 'fake',
    resolveCommand: async (command) => ({ command, warning: null }),
    // 线程标识可预测，才能在建线程之前先给它建好工作树。
    newId: () => `t-${(issued += 1)}`,
  });
  return kit;
}

async function create(kit: Kit, commandId: string, cwd: string, driverId = 'fake'): Promise<string> {
  const receipt = await kit.orchestrator.execute({ commandId, type: 'thread.create', driverId, command: ['/fake/agent'], cwd });
  assert.ok(receipt.ok, JSON.stringify(receipt));
  if (!receipt.ok || receipt.threadId === undefined) throw new Error('建线程失败');
  return receipt.threadId;
}

describe('建线程（FR-THR-01、02）', () => {
  it('FR-THR-01、02 在项目下新建线程：选提供方、选模式、在项目根跑还是新工作树；不关联项目的临时线程默认监督', async () => {
    const kit = setup();
    try {
      const capabilities = { permissionModes: ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as PermissionMode[] };
      const config = loadProjectConfig(kit.repo);
      assert.ok(config.ok, JSON.stringify(config));
      if (!config.ok) return;

      // ① 在项目根跑：不需要工作树；没人改过默认值，模式就是监督
      const atRoot = await create(kit, 'c1', kit.repo);
      assert.equal(atRoot, 't-1');
      assert.equal(kit.store.getThread(atRoot)?.driverId, 'fake', '提供方由人选定');
      assert.equal(kit.workspace.getWorktree(atRoot), null, '直接跑在项目根，没有独立工作树');
      assert.equal(kit.workspace.isReady(atRoot), true);
      assert.deepEqual(kit.permissions.resolveMode({ projectRoot: kit.repo, capabilities }), {
        ok: true,
        mode: 'supervised',
        source: 'builtin',
      });

      // ② 在新工作树跑：线程的工作目录是它自己的工作树；安装跑完之前不启动智能体
      const worktree = kit.workspace.createWorktree({ threadId: 't-2', repoRoot: kit.repo, config: config.config, title: '加登录页' });
      assert.ok(worktree.ok, JSON.stringify(worktree));
      if (!worktree.ok) return;
      const inWorktree = await create(kit, 'c2', worktree.worktree.path);
      assert.equal(inWorktree, 't-2');
      assert.equal(kit.store.getThread(inWorktree)?.cwd, worktree.worktree.path, '线程的工作目录是它自己的工作树');
      assert.equal(kit.workspace.isReady(inWorktree), false, '安装结束前不启动智能体');
      kit.workspace.approveCommand({ projectRoot: kit.repo, kind: 'install', command: ['/bin/echo', 'something-else'] });
      assert.equal((await kit.workspace.runInstall('t-2')).ok, false, '批准的不是这条命令，安装不跑');
      assert.equal(kit.workspace.isReady(inWorktree), false);
      kit.workspace.approveCommand({ projectRoot: kit.repo, kind: 'install', command: ['/bin/echo', 'installing'] });
      assert.equal((await kit.workspace.runInstall('t-2')).ok, true);
      assert.equal(kit.workspace.isReady(inWorktree), true, '安装跑完，可以启动了');

      // 模式：这个项目的默认值被改成了“自动接受编辑”（经过二次确认），项目下的线程跟着它
      const pending = kit.permissions.requestDefaultChange({ scope: 'project', projectRoot: kit.repo, to: 'autoAcceptEdits' });
      assert.ok(kit.permissions.confirmDefaultChange(pending.nonce, 'autoAcceptEdits').ok);
      assert.deepEqual(kit.permissions.resolveMode({ projectRoot: kit.repo, capabilities }), {
        ok: true,
        mode: 'autoAcceptEdits',
        source: 'project',
      });
      // 明确选了提供方不支持的模式：不启动，如实拒绝，不悄悄换一档
      const narrow = { permissionModes: ['supervised'] as PermissionMode[] };
      assert.equal(kit.permissions.resolveMode({ requested: 'fullAccess', projectRoot: kit.repo, capabilities: narrow }).ok, false);

      // ③ 不关联项目的临时线程：不在任何仓库里，也不受项目默认值影响
      const temp = await create(kit, 'c3', kit.dir);
      assert.equal(temp, 't-3');
      assert.equal(kit.workspace.getWorktree(temp), null);
      assert.deepEqual(kit.permissions.resolveMode({ projectRoot: null, capabilities }), {
        ok: true,
        mode: 'supervised',
        source: 'builtin',
      });

      // 没有这个提供方：不建线程
      const unknown = await kit.orchestrator.execute({ commandId: 'c4', type: 'thread.create', driverId: 'nope', command: ['/x'], cwd: kit.dir });
      assert.equal(unknown.ok, false);
      assert.equal(kit.store.listThreads({ includeArchived: true }).length, 3);
    } finally {
      kit.cleanup();
    }
  });
});
