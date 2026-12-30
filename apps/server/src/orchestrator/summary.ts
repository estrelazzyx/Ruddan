/**
 * 线程摘要：把状态库里的线程记录拼成对外的那一份（契约里的 ThreadSummary）。
 * 列表一次取齐装饰用的数据，避免每个线程各查几遍。
 */
import type { ThreadSummary } from '@marina/contracts';
import type { Core } from './core.ts';

interface Decorations {
  sides: ReadonlyMap<string, string>;
  waits: ReturnType<Core['waits']['summaries']>;
  pinned: ReadonlySet<string>;
  pending: ReadonlyMap<string, number>;
  /** 线程 → 它的工作树分支。 */
  branches: ReadonlyMap<string, string>;
  /** 线程 → 首屏上属于它的待办数。 */
  inboxCounts: ReadonlyMap<string, number>;
  /** 项目根 → 用户登记时用的名字。 */
  projectTitles: ReadonlyMap<string, string>;
}

function decorations(core: Core): Decorations {
  const pinned = new Set(core.modules.threads.listPinned());
  const branches = new Map<string, string>();
  for (const record of core.modules.workspace.listWorktrees({ includeRemoved: true })) {
    if (record.removedAt === null) branches.set(record.threadId, record.branch);
  }
  const inboxCounts = new Map<string, number>();
  for (const entry of core.modules.inbox.visible()) {
    inboxCounts.set(entry.threadId, (inboxCounts.get(entry.threadId) ?? 0) + 1);
  }
  const projectTitles = new Map(core.modules.projects.list().map((project) => [project.id, project.title]));
  const sides = new Map(core.store.db.raw.prepare('SELECT id,parent FROM side_chats').all()
    .map(row => [String(row.id), String(row.parent)]));
  return { sides, pinned, branches, inboxCounts, projectTitles, pending: core.modules.threads.queue.pendingCounts(),
    waits: core.waits.summaries() };
}

export function summarize(core: Core, thread: ThreadSummary, deco: Decorations = decorations(core)): ThreadSummary {
  const capabilities = core.capabilities(thread.driverId) ?? thread.provider.capabilities;
  const instanceId = thread.provider.instanceId;
  const label = instanceId ? core.modules.profiles?.label(instanceId) ?? thread.driverId : thread.provider.label;
  return {
    ...thread,
    ...(deco.sides.has(thread.id) ? { sideOf: deco.sides.get(thread.id) } : {}),
    waitingFor: deco.waits.get(thread.id) ?? thread.waitingFor,
    command: instanceId ? [thread.driverId] : thread.command,
    environmentId: core.environment.id,
    environmentName: core.environment.name,
    projectTitle: thread.projectId === null ? null : (deco.projectTitles.get(thread.projectId) ?? thread.projectTitle),
    provider: { ...thread.provider, label, capabilities },
    branch: deco.branches.get(thread.id) ?? null,
    openInboxCount: deco.inboxCounts.get(thread.id) ?? 0,
    isPinned: deco.pinned.has(thread.id),
    pendingFollowUps: deco.pending.get(thread.id) ?? 0,
    sessionAlive: core.hasSession(thread.id),
  };
}

export function listSummaries(core: Core, includeArchived: boolean): ThreadSummary[] {
  const deco = decorations(core);
  return core.store.listThreads({ includeArchived }).map((thread) => summarize(core, thread, deco));
}
