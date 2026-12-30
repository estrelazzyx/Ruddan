/**
 * 线程列表与新建线程的打桩：env.status、provider.adapters、project.list、thread.list、thread.create。
 * 纯逻辑，不依赖 React 与 DOM。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type ProjectInfo,
  type StubContext,
  type StubMethods,
  type StubWorld,
  type ThreadCreateParams,
  type ThreadSummary,
  type TransportResult,
  type WorktreeInfo,
} from '../../../lib/transport.ts';
import { adapterLabel } from '../../../lib/stub/world.ts';
import { appendEvent } from '../shared/bridge.ts';
import { createEngine, type EngineOptions } from '../shared/engine.ts';
import { pickMode } from '../shared/mode.ts';

export interface ThreadListStubOptions extends EngineOptions {
  /** 新工作树的准备时间，默认 1800 毫秒。 */
  setupMs?: number;
}

/** 置顶的在前；其余按最近更新时间倒序。 */
export function sortThreads(threads: readonly ThreadSummary[]): ThreadSummary[] {
  return [...threads].sort((a, b) => {
    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

const MAX_ARGS = 32;

export function createThreadListStub(world: StubWorld, options: ThreadListStubOptions = {}): Partial<StubMethods> {
  const schedule = options.schedule ?? ((fn: () => void, delayMs: number): unknown => setTimeout(fn, delayMs));
  const setupMs = options.setupMs ?? 1800;
  const engine = createEngine(world, options);

  /**
   * 新建线程。校验与服务端一致：参数不对就拒绝，提供方不支持的档位绝不顶替（FR-PRM-01、06）。
   * 开了新工作树就先等它准备好（FR-WS-11）；在工作区根运行则立刻可用。
   */
  const createThread = (ctx: StubContext, params: ThreadCreateParams): TransportResult<'thread.create'> => {
    const adapter = world.adapters.find((candidate) => candidate.id === params.driverId);
    if (!params.driverId || !adapter) throw new TransportError('invalid_params', '请选择一种接入方式');
    if (params.providerInstanceId) {
      throw new TransportError('unsupported', '提供方实例尚未接入：请直接给出驱动与命令');
    }
    if (!Array.isArray(params.command) || params.command.length === 0 || params.command.length > MAX_ARGS) {
      throw new TransportError('invalid_params', `command 必须是 1 到 ${MAX_ARGS} 个字符串的数组`);
    }
    for (const arg of params.command) {
      if (typeof arg !== 'string' || arg.length === 0) throw new TransportError('invalid_params', 'command 的每一项都必须是非空字符串');
    }

    const project: ProjectInfo | null =
      params.projectRoot === undefined ? null : (world.projects.find((candidate) => candidate.root === params.projectRoot) ?? null);
    if (params.projectRoot !== undefined && !project) throw new TransportError('invalid_params', 'projectRoot 不是已经登记过的项目');
    const cwd = params.cwd ?? project?.root;
    if (cwd === undefined) throw new TransportError('invalid_params', '临时线程必须给出工作目录 cwd');
    if (!cwd.startsWith('/')) throw new TransportError('invalid_params', 'cwd 必须是绝对路径');
    const worktree = params.worktree === 'new';
    if (worktree && !project) throw new TransportError('invalid_params', '新建工作树需要一个项目：请给出 projectRoot');

    // 给了运行模式就必须是这个提供方支持的；没给就用设置里的默认档（FR-PRM-02）。
    // 终端型驱动不声明任何档位（权限由那个程序自己管），这时记默认的监督，界面照实显示“没有可用的运行模式”。
    const declared = adapter.capabilities.permissionModes;
    if (params.mode !== undefined && declared.length > 0 && !declared.includes(params.mode)) {
      throw new TransportError('invalid_params', '这个提供方不支持这档运行模式。');
    }
    const mode = declared.length === 0 ? 'supervised' : (params.mode ?? pickMode(declared, world.settings.defaultMode));
    if (mode === null) throw new TransportError('invalid_params', '这个提供方没有可用的运行模式。');

    const id = `thr-new-${world.threads.filter((thread) => thread.id.startsWith('thr-new-')).length + 1}`;
    const now = ctx.now();
    const title = params.title?.trim() || (project ? `新线程 · ${project.title}` : '新线程');
    const status = worktree ? 'waiting' : 'idle';
    const reason = worktree ? 'working-tree-setup' : null;
    const thread: ThreadSummary = {
      id,
      projectId: project?.id ?? null,
      projectTitle: project?.title ?? null,
      environmentId: world.env.environmentId,
      environmentName: world.env.name,
      title,
      provider: { instanceId: null, label: adapterLabel(adapter.id), model: params.model ?? null, capabilities: adapter.capabilities },
      driverId: adapter.id,
      mode,
      model: params.model ?? null,
      command: [...params.command],
      cwd: worktree && project ? `${project.root}/.marina/worktrees/${id}` : cwd,
      workspace: worktree ? 'worktree' : 'root',
      branch: worktree ? `marina/${id}` : null,
      status,
      statusReason: reason,
      state: status,
      stateReason: reason,
      waitingFor: worktree ? { reason: '正在准备新工作树（安装依赖）', wakeSource: null } : null,
      openInboxCount: 0,
      isPinned: false,
      isArchived: false,
      sessionAlive: !worktree,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
    };
    world.threads.push(thread);
    ctx.push({ type: 'thread.changed', threadId: id });
    appendEvent(ctx, thread, { type: 'thread.created', title });

    const commandId = params.commandId ?? `create-${id}`;
    if (!worktree || !project) return { commandId, warning: null, thread };

    const info: WorktreeInfo = {
      threadId: id,
      threadTitle: thread.title,
      path: thread.cwd,
      branch: thread.branch ?? `marina/${id}`,
      baseBranch: 'main',
      diskBytes: 0,
      status: 'active',
      prUrl: null,
    };
    world.worktrees.push(info);
    // 准备好之后线程才进入空闲，智能体才可以启动；准备期间排队的消息跟着发出去。
    schedule(() => {
      info.diskBytes = 384 * 1024 * 1024;
      engine.completeSetup(ctx, thread);
    }, setupMs);
    return { commandId, warning: '正在准备新工作树（安装依赖），准备好之前发出去的消息会自动排队。', thread };
  };

  return {
    'env.status': (_params, ctx) => ({ ...world.env, now: ctx.now() }),

    'provider.adapters': () => ({ adapters: world.adapters }),

    'project.list': () => ({ projects: [...world.projects] }),

    'thread.list': ({ includeArchived = false }) => ({
      threads: sortThreads(world.threads.filter((thread) => includeArchived || !thread.isArchived)),
    }),

    'thread.create': (params, ctx) => createThread(ctx, params),
  };
}
