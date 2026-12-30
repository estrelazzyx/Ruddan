import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_ENVIRONMENT_SETTINGS } from '@marina/contracts';
import type { ProviderAdapter } from '@marina/provider-core';
import { Db } from '../src/db.ts';
import { Inbox } from '../src/inbox/index.ts';
import { Orchestrator, type OrchestratorDeps } from '../src/orchestrator/index.ts';
import { Permissions } from '../src/permissions/index.ts';
import { Projects } from '../src/projects.ts';
import { SessionRunner } from '../src/sessions.ts';
import { Store } from '../src/store.ts';
import { Threads } from '../src/threads/index.ts';
import { Workspace } from '../src/workspace/index.ts';
import { FakeAdapter } from './fake-adapter.ts';

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `marina-test-${prefix}-`));
}

/** 测试里装配好的领域模块，和正式装配用的是同一批类。 */
export interface KernelModulesOfTest {
  workspace: Workspace;
  threads: Threads;
  permissions: Permissions;
  inbox: Inbox;
  projects: Projects;
}

export interface Kernel {
  dataDir: string;
  db: Db;
  store: Store;
  orchestrator: Orchestrator;
  runner: SessionRunner;
  modules: KernelModulesOfTest;
  /** 用默认假适配器时有值；传入了自定义适配器表时为 undefined。 */
  adapter: FakeAdapter | undefined;
  /** 模拟进程崩溃：不收尾、不恢复，直接丢掉这个实例。 */
  abandon(): void;
  /** 正常关闭。 */
  close(): void;
}

export function bootKernel(dataDir: string, adapters?: ReadonlyMap<string, ProviderAdapter>, overrides: Partial<OrchestratorDeps> = {}): Kernel {
  const table = adapters ?? new Map<string, ProviderAdapter>([['fake', new FakeAdapter()]]);
  const db = new Db(join(dataDir, 'marina.db'));
  const store = new Store(db);
  const environment = { id: 'env-test', name: '测试环境' };
  // 闲置回收在测试里不启动：没有定时器，行为完全由用例驱动。
  const workspace = new Workspace(db);
  const threads = new Threads(db, { idleMs: null });
  const permissions = new Permissions(db);
  const projects = new Projects(db);
  const inbox = new Inbox(db, {
    store,
    environment,
    projectOf: (threadId) => store.getThread(threadId)?.projectId ?? null,
    approvalOf: (threadId, requestId) => permissions.approvalDetails(threadId, requestId),
  });
  const orchestrator = new Orchestrator({
    store,
    modules: { workspace, threads, permissions, inbox, projects },
    environment,
    settings: () => DEFAULT_ENVIRONMENT_SETTINGS,
    capabilities: (driverId) => table.get(driverId)?.capabilities,
    hasDriver: (driverId) => table.has(driverId),
    resolveCommand: async (command) => ({ command, warning: null }),
    ...overrides,
  });
  const runner = new SessionRunner({
    store,
    adapters: table,
    record: (threadId, event) => orchestrator.recordProviderEvent(threadId, event),
    commit: (threadId, events, state, completion) => orchestrator.commit(threadId, events, state, completion),
    ensureReady: (threadId) => orchestrator.ensureWorkspaceReady(threadId),
  });
  orchestrator.attach(runner);
  orchestrator.recover();
  return {
    dataDir,
    db,
    store,
    orchestrator,
    runner,
    modules: { workspace, threads, permissions, inbox, projects },
    adapter: table.get('fake') instanceof FakeAdapter ? (table.get('fake') as FakeAdapter) : undefined,
    abandon: () => { orchestrator.waits.close(); db.close(); },
    close: () => {
      // 先停回收器：它若还挂着定时器，到点会去查已经关掉的库。
      threads.reclaimer.stop();
      orchestrator.waits.close();
      runner.killAll();
      db.close();
    },
  };
}

/** 新建一个线程，返回它的标识。 */
export async function createThread(kernel: Kernel, commandId = 'create-1'): Promise<string> {
  const receipt = await kernel.orchestrator.execute({
    commandId,
    type: 'thread.create',
    driverId: kernel.adapter === undefined ? 'pty' : 'fake',
    command: kernel.adapter === undefined ? ['/bin/sh'] : ['/fake/agent'],
    cwd: kernel.dataDir,
  });
  if (!receipt.ok || receipt.threadId === undefined) throw new Error(`建线程失败：${JSON.stringify(receipt)}`);
  return receipt.threadId;
}

/** 等到某个条件成立；超时则抛错并带上诊断信息。 */
export async function waitFor(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${what}`);
}
