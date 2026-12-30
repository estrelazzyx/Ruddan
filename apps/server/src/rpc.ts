import { deferredRaces } from './race/methods.ts';
import { triggerHandlers } from './triggers/rpc.ts';
import { botHandlers } from './im/rpc.ts';
import { chatParents, delegationHandlers } from './delegation/rpc.ts';
import { cleanupWorktree, worktreeList } from './workspace/rpc.ts';
import { pendingCheckpoint } from './orchestrator/turn-checkpoint.ts';
import { pendingRestore } from './orchestrator/restore-journal.ts';
import { checkInstall, installInfo, localCommandAccess, revokeInstall } from './workspace/installation.ts';
import { listActivity } from './activity/index.ts';
import { diagnose, safeFinding } from './diagnostics.ts';
import { sideHandlers } from './side-chats.ts';
import { fileHandlers, type FileMethod } from './files/handlers.ts';
import { folders } from './onboarding/project.ts';
import { onboardingHandlers, type OnboardingMethod } from './onboarding/index.ts';
import { usageHandlers, type UsageMethod, type UsageService } from './usage/index.ts';
import { notificationHandlers, type NotificationMethod } from './notifications/index.ts';
import { localTelemetryOnly, settingsForConnection, telemetryHandlers, type LocalTelemetry } from './telemetry.ts';
import { linkedIssues, recentIssues, updateIssue } from './issues.ts';
import { terminalHandlers, userSnapshot, type TerminalMethod } from './terminal/rpc.ts';
import type { terminalRuntime } from './terminal/runtime.ts';
import type { TerminalService } from './terminal/service.ts';
import { linkedPr } from './linked-pr.ts';
import { deferredReviews, type ReviewMethod } from './review-methods.ts';
import { randomUUID } from 'node:crypto';
import { readWork } from './orchestrator/work-mode.ts';
import {
  BOARD_LANES,
  METHOD_META,
  RpcError,
  hasAllScopes,
  scopesForCommand,
  type Accepted,
  type CommandReceipt,
  type DiscoveryReport,
  type EnvDescriptor,
  type EnvStatus,
  type InboxKind,
  type PermissionMode,
  type ProviderCapabilities,
  type RpcMethodName,
  type RpcParams,
  type RpcResult,
  type Scope,
  type SessionInfo,
  type ThreadSummary,
} from '@marina/contracts';
import { AuthError, type AuthService } from '@marina/remote-auth';
import type { Orchestrator } from './orchestrator/index.ts';
import { invalid, optionalInt, optionalText, recordOf, textOf } from './params.ts';
import type { Projects } from './projects.ts';
import { authHandlers, type AuthMethod } from './remote/methods.ts';
import { BOOTSTRAP_METHODS, rpcCodeOfAuthError } from './remote/policy.ts';
import type { SettingsStore } from './settings.ts';
import { providerTarget, validateCommand } from './validate.ts';

export interface AppContext {
  triggers: import('./triggers/service.ts').TriggerService;
  bots: import('./im/service.ts').ChatBots;
  telemetry: LocalTelemetry;
  firstRun: import('./onboarding/state.ts').FirstRunStore;
  usage: UsageService;
  notifications: import('./notifications/index.ts').Notifications;
  prServices?: { confirmEdit?: typeof import('./native-confirm.ts').confirmOnDesktop; request: typeof fetch; credential: typeof import('./forge.ts').platformToken };
  issueServices?: import('./issue-search.ts').IssueServices;
  mergeServices?: import('./pr-merge.ts').MergeServices;
  terminals: ReturnType<typeof terminalRuntime>;
  autoMerge: import('./auto-merge.ts').AutoMergeQueue;
  prWatch: import('./pr-watch.ts').PrMonitor;
  verification: import('./verification.ts').VerificationService;
  getStatus: () => EnvStatus;
  orchestrator: Orchestrator;
  projects: Projects;
  settings: SettingsStore;
  /** 配对、会话与访客链接（FR-RMT-04 到 10）。 */
  auth: AuthService;
  providerPaths: import('./providers/paths.ts').ProviderPaths;
  profiles: import('./providers/profiles.ts').Profiles;
  discover: () => Promise<DiscoveryReport>;
  adapters: () => { id: string; capabilities: Readonly<ProviderCapabilities> }[];
}

/**
 * 一条客户端连接。作用域决定它能调用哪些方法（FR-RMT-06）。
 * 授权只来自两处：本机回环连接（持有全部作用域），或远程连接握手时换到的会话；从不来自 Host 或 Origin。
 */
export interface Connection {
  watchTerminal?(id: string, service: TerminalService): void;
  unwatchTerminal?(id: string): void;
  readonly scopes: readonly Scope[];
  /** 访客链接只能触及被分享的那一个线程（FR-RMT-10）。本机连接与普通会话没有这个限制。 */
  readonly restrictToThread?: string | undefined;
  /** 远程连接还没完成握手：只能调白名单里的方法。本机连接与握手通过的连接没有这一项。 */
  readonly pending?: true | undefined;
  /** 远程连接握手时换到的会话；本机连接没有。 */
  readonly sessionId?: string | undefined;
  /** 连接所经通道的事实与来源地址：远程握手与防暴力尝试要用。本机连接没有。 */
  readonly transport?: { facts: { loopback: boolean; tls: boolean }; source: string } | undefined;
  /** 握手通过之后由 session.open 调用：这条连接从此按给定的会话鉴权。只有远程网关的连接实现它。 */
  adopt?(session: SessionInfo): void;
  /** 开始缓存一个线程的新事件，直到 follow() 被调用，保证重放与实时推送之间不漏事件。 */
  catchUp(threadId: string): void;
  /** 切换到实时推送：只送序号大于 lastSeq 的事件。 */
  follow(threadId: string, lastSeq: number): void;
  unfollow(threadId: string): boolean;
}

const HISTORY_LIMIT_MAX = 5000;

type Params = Record<string, unknown>;

const isRecord = (value: unknown): value is Params => typeof value === 'object' && value !== null && !Array.isArray(value);

function requireThread(ctx: AppContext, threadId: string): string {
  if (ctx.orchestrator.getThread(threadId) === null) throw new RpcError('not_found', '线程不存在');
  return threadId;
}

/** 幂等标识：客户端给了就用它的，没给由服务端生成（那样重试就没有保护）。 */
function commandIdOf(params: Params, key: string): string {
  return externalCommandId(optionalText(params, key) ?? randomUUID());
}

function externalCommandId(id: string): string {
  // 仅服务端发起的 PR 起草消息可以关联后续回合，普通聊天不能伪造该标识。
  if (/^rd-(?:task|mail|im|trigger|side)-/.test(id)) invalid('该标识由服务器管理的任务保留');
  if (id.startsWith('pr-draft-')) invalid('该标识由 PR 起草功能保留');
  return id;
}

function readPage(ctx: AppContext, threadId: string, fromSeq: number, limit: number): { events: RpcResult<'thread.history'>['events']; hasMore: boolean } {
  const events = ctx.orchestrator.readEvents(threadId, fromSeq, limit + 1);
  const hasMore = events.length > limit;
  return { events: hasMore ? events.slice(0, limit) : events, hasMore };
}

/** 提交一条写指令并返回回执。作用域不够、指令被拒都在这里变成 RPC 错误。 */
async function execute(ctx: AppContext, conn: Connection, command: unknown): Promise<Extract<CommandReceipt, { ok: true }>> {
  const validated = validateCommand(command, id => ctx.profiles.find(id));
  if (validated.ok && !hasAllScopes(conn.scopes, scopesForCommand(validated.command))) {
    throw new RpcError('permission_denied', `这条指令需要作用域：${scopesForCommand(validated.command).join('、')}`);
  }
  const receipt = await ctx.orchestrator.execute(command);
  if (!receipt.ok) throw new RpcError(receipt.error.code, receipt.error.message, receipt.error.data);
  return receipt;
}

/** 写方法成功时统一返回 accepted。 */
async function run(ctx: AppContext, conn: Connection, command: unknown): Promise<Accepted> {
  const receipt = await execute(ctx, conn, command);
  return { accepted: true, commandId: receipt.commandId, warning: receipt.warning };
}

const thread = (params: unknown): string => textOf(recordOf(params), 'threadId');

/** 内核此刻真正实现了的方法。没有列在这里的，调用会得到 not_implemented 或 method_not_found。 */
type Implemented =
  | keyof typeof triggerHandlers
  | keyof typeof botHandlers
  | keyof typeof delegationHandlers
  | keyof typeof deferredRaces
  | OnboardingMethod
  | UsageMethod
  | NotificationMethod
  | keyof typeof telemetryHandlers
  | 'activity.list'
  | 'diagnostics.run'
  | 'provider.adapters'
  | 'provider.paths'
  | 'provider.instances'
  | 'provider.instanceSettings'
  | 'provider.saveInstance'
  | 'provider.removeInstance'
  | 'provider.probeInstance'
  | 'provider.signInCommand'
  | 'provider.setPath'
  | 'provider.discover'
  | 'env.status'
  | 'env.describe'
  | keyof typeof sideHandlers
  | FileMethod
  | 'project.folders'
  | 'project.list'
  | 'project.open'
  | 'project.approveCommand'
  | 'workspace.installInfo'
  | 'workspace.revokeInstall'
  | 'thread.list'
  | 'thread.board'
  | 'thread.moveCard'
  | 'issue.search'
  | 'issue.list'
  | 'thread.issue'
  | 'thread.get'
  | 'thread.create'
  | 'thread.subscribe'
  | 'thread.history'
  | 'thread.unsubscribe'
  | 'thread.send'
  | 'thread.previewSwitch'
  | 'thread.switchProvider'
  | 'thread.steer'
  | 'thread.respond'
  | 'thread.stop'
  | 'thread.goal'
  | 'thread.setMode'
  | 'thread.archive'
  | 'thread.resize'
  | 'thread.pin'
  | 'thread.wait'
  | 'thread.retry'
  | 'thread.followUp.cancel'
  | TerminalMethod
  | 'terminal.input'
  | 'terminal.snapshot'
  | ReviewMethod
  | 'git.worktrees'
  | 'git.cleanupWorktree'
  | 'checkpoint.list'
  | 'checkpoint.retry'
  | 'checkpoint.revert'
  | 'inbox.list'
  | 'inbox.resolve'
  | 'inbox.snooze'
  | 'inbox.unsnooze'
  | 'inbox.dismiss'
  | 'settings.get'
  | 'settings.update'
  | AuthMethod;

type Handlers = {
  [M in Implemented]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
};

const HANDLERS: Handlers = {
  ...triggerHandlers,
  ...botHandlers,
  ...delegationHandlers,
  ...deferredRaces,
  ...authHandlers,
  ...sideHandlers,
  ...fileHandlers,
  ...onboardingHandlers,
  ...usageHandlers,
  ...notificationHandlers,
  ...telemetryHandlers,
  ...deferredReviews,
  'git.worktrees': worktreeList,
  'git.cleanupWorktree': cleanupWorktree,
  ...terminalHandlers,
  'activity.list': listActivity,
  'diagnostics.run': diagnose,
  'provider.adapters': (ctx) => ({ adapters: ctx.adapters() }),
  'provider.paths': (ctx, conn, params) => ctx.providerPaths.list(conn, params),
  'provider.instances': (ctx, conn, params) => ctx.profiles.choices(conn, params),
  'provider.instanceSettings': (ctx, conn, params) => ctx.profiles.settings(conn, params),
  'provider.saveInstance': (ctx, conn, params) => {
    const saved = ctx.profiles.save(conn, params);
    ctx.orchestrator.resumeQueuedTurns();
    return saved;
  },
  'provider.removeInstance': (ctx, conn, params) => ctx.profiles.remove(conn, params),
  'provider.probeInstance': (ctx, conn, params) => ctx.profiles.probe(conn, params),
  'provider.signInCommand': (ctx, conn, params) => ctx.profiles.signInCommand(conn, params),
  'provider.setPath': (ctx, conn, params) => ctx.providerPaths.set(conn, params),
  'provider.discover': async (ctx, conn) => {
    const report = await ctx.discover();
    if (!conn.transport && conn.sessionId === undefined && conn.restrictToThread === undefined) return report;
    return { ...report, findings: report.findings.map(f =>
      f.status === 'overrideInvalid' || (f.status === 'found' && f.customPath) ? safeFinding(f) : f) };
  },
  'env.status': (ctx) => ctx.getStatus(),
  // 任何人都能读，不带任何凭据，也不暴露本机路径（FR-SEC-07）。
  'env.describe': (ctx) => {
    const status = ctx.getStatus();
    return { environmentId: status.environmentId, name: status.name, version: status.version, protocol: status.protocol, now: status.now };
  },

  'project.folders': (_ctx, conn, params) => {
    if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
      throw new RpcError('permission_denied', '仅在本机选择文件夹');
    }
    const input = recordOf(params);
    if (Object.keys(input).some(key => !['path', 'search', 'offset'].includes(key))) invalid('未知的目录选择参数');
    return folders(input);
  },
  'project.list': (ctx) => ({ projects: ctx.projects.list() }),
  'project.open': (ctx, _conn, params) => {
    const path = textOf(recordOf(params), 'path', 4096);
    try {
      return { project: ctx.projects.open(path) };
    } catch (error) {
      throw new RpcError('invalid_params', error instanceof Error ? error.message : '项目目录不可用');
    }
  },
  'workspace.installInfo': installInfo,
  'workspace.revokeInstall': revokeInstall,
  'project.approveCommand': (ctx, conn, params) => {
    localCommandAccess(conn);
    const input = recordOf(params);
    const projectRoot = ctx.projects.realPath(textOf(input, 'projectRoot', 4096));
    if (projectRoot === null) throw new RpcError('invalid_params', 'projectRoot 不是已存在的目录');
    if (input.kind !== 'install' && input.kind !== 'verify') invalid('kind 只能是 install 或 verify');
    if (!Array.isArray(input.command) || input.command.length === 0 || input.command.length > 32) invalid('command 必须是不超过 32 项的数组');
    const command: string[] = [];
    for (const item of input.command) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 4096 || item.includes('\0')) invalid('command 的每一项都必须是字符串');
      command.push(item);
    }
    if (input.threadId !== undefined || input.expectedVersion !== undefined) {
      if (input.kind !== 'install') invalid('只有工作树安装可以携带线程与版本');
      if (checkInstall(ctx, conn, input, 'approve').projectRoot !== projectRoot) throw new RpcError('conflict', '项目目录已更改');
    } else {
      const config = ctx.orchestrator.modules.workspace.loadConfig(projectRoot);
      if (!config.ok || JSON.stringify(config.config[input.kind]) !== JSON.stringify(command)) throw new RpcError('conflict', '命令与当前项目配置不符');
    }
    ctx.orchestrator.modules.workspace.approveCommand({ projectRoot, kind: input.kind, command });
    return { accepted: true, commandId: randomUUID(), warning: null };
  },

  'thread.board': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客无法浏览看板');
    const input = recordOf(params ?? {});
    if (input.archived !== undefined && typeof input.archived !== 'boolean') invalid('archived 必须是布尔值');
    return ctx.orchestrator.board.list(input.archived === true);
  },
  'thread.moveCard': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客无法移动卡片');
    const input = recordOf(params);
    const lane = input.lane === 'auto' ? 'auto' : BOARD_LANES.find(value => value === input.lane);
    if (!lane) invalid('未知的看板列');
    const beforeThreadId = optionalText(input, 'beforeThreadId');
    return ctx.orchestrator.board.move({
      threadId: textOf(input, 'threadId'), commandId: externalCommandId(textOf(input, 'commandId')),
      expectedVersion: textOf(input, 'expectedVersion'), lane, ...(beforeThreadId ? { beforeThreadId } : {}),
    });
  },
  'thread.list': (ctx, conn, params) => {
    const input = recordOf(params ?? {});
    if (input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean') invalid('includeArchived 必须是布尔值');
    const threads = ctx.orchestrator.listThreads(input.includeArchived === true);
    // 访客链接只看得到被分享的那一个线程，别的线程连标题都不给看（FR-RMT-10）。
    const only = conn.restrictToThread;
    if (only === undefined) {
      const parents = chatParents(ctx);
      for (const thread of threads) {
        const parent = parents.get(thread.id);
        if (parent) Object.assign(thread, parent);
      }
      return { threads };
    }
    return { threads: threads.filter(thread => thread.id === only).map(thread => {
      delete thread.sideOf;
      return thread;
    }) };
  },
  'issue.search': async (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined || conn.transport || conn.sessionId) throw new RpcError('permission_denied', '仅可在本机查询远端工单');
    const { searchIssues } = await import('./issue-search.ts');
    return searchIssues(params, ctx.issueServices);
  },
  'issue.list': (ctx, conn) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客无法浏览工单');
    return { issues: recentIssues(ctx.orchestrator.store.db) };
  },
  'thread.issue': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客无法管理工单');
    const id = requireThread(ctx, thread(params));
    if (ctx.orchestrator.getThread(id)?.isArchived) throw new RpcError('conflict', '线程已归档');
    return { issues: updateIssue(ctx.orchestrator.store.db, id, params.action, params.issue) };
  },
  'thread.get': (ctx, _conn, params) => {
    const threadId = requireThread(ctx, thread(params));
    const pr = _conn.restrictToThread ? null : linkedPr(ctx, threadId);
    if (pr?.snapshot) {
      // 线程页只显示状态，完整评论和检查项由审查包提供。
      pr.snapshot.comments = [];
      pr.snapshot.checks = [];
    }
    const issues = _conn.restrictToThread === undefined ? linkedIssues(ctx.orchestrator.store.db, threadId) : [];
    const summary = ctx.orchestrator.getThread(threadId) as ThreadSummary;
    if (_conn.restrictToThread !== undefined) delete summary.sideOf;
    else {
      const parent = chatParents(ctx, threadId).get(threadId);
      if (parent) Object.assign(summary, parent);
      if (summary.sideOf) summary.parentTitle = ctx.orchestrator.store.getThread(summary.sideOf)?.title;
    }
    if (_conn.restrictToThread === undefined && summary.waitingFor?.wakeSource === 'thread') {
      summary.waitingFor.targetThreadId = ctx.orchestrator.waits.target(threadId);
    }
    const work = _conn.restrictToThread ? undefined : readWork(ctx.orchestrator.store.db, threadId);
    return { thread: summary, ...(work ? {work}:{}), ...(issues.length ? { issues } : {}), ...(pr ? { pr } : {}) };
  },
  'thread.create': async (ctx, conn, params) => {
    const input = recordOf(params);
    const receipt = await execute(ctx, conn, { ...input, type: 'thread.create', commandId: commandIdOf(input, 'commandId') });
    const created = receipt.threadId === undefined ? null : ctx.orchestrator.getThread(receipt.threadId);
    if (created === null) throw new RpcError('internal', '线程已建成但读不回来');
    return { accepted: true, commandId: receipt.commandId, warning: receipt.warning, thread: created };
  },
  'thread.history': (ctx, _conn, params) => {
    const input = recordOf(params);
    const threadId = requireThread(ctx, thread(input));
    const limit = optionalInt(input, 'limit', 1, HISTORY_LIMIT_MAX) ?? HISTORY_LIMIT_MAX;
    return readPage(ctx, threadId, optionalInt(input, 'fromSeq', 1, Number.MAX_SAFE_INTEGER) ?? 1, limit);
  },
  'thread.subscribe': (ctx, conn, params) => {
    const input = recordOf(params);
    const threadId = requireThread(ctx, thread(input));
    const limit = optionalInt(input, 'limit', 1, HISTORY_LIMIT_MAX) ?? HISTORY_LIMIT_MAX;
    const fromSeq = optionalInt(input, 'fromSeq', 1, Number.MAX_SAFE_INTEGER) ?? 1;
    // 先开始缓存，再重放，这样两者之间产生的事件不会漏。
    conn.catchUp(threadId);
    const page = readPage(ctx, threadId, fromSeq, limit);
    if (page.hasMore) {
      // 这一页没读完，保持缓存状态。客户端翻完历史后带新的游标再调一次。
      return page;
    }
    const last = page.events.at(-1);
    conn.follow(threadId, last === undefined ? fromSeq - 1 : last.seq);
    return page;
  },
  'thread.unsubscribe': (_ctx, conn, params) => {
    conn.unfollow(thread(params));
    return {};
  },
  'thread.wait': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能更改等待状态');
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'thread.wait', commandId: commandIdOf(input, 'commandId') });
  },
  'thread.previewSwitch': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能切换智能体');
    const input = recordOf(params);
    const target = providerTarget(input.target);
    if (!target || Object.keys(input).some(k => k !== 'threadId' && k !== 'target')) {
      throw new RpcError('invalid_params', '请核对目标智能体、模型和上下文预算');
    }
    return ctx.orchestrator.previewSwitch(thread(input), target);
  },
  'thread.switchProvider': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能切换智能体');
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'thread.switchProvider', commandId: externalCommandId(textOf(input, 'clientMessageId', 128)) });
  },
  'thread.send': (ctx, conn, params) => {
    const input = recordOf(params);
    if ((input.workMode !== undefined || input.approvedPlan !== undefined) &&
        (conn.restrictToThread !== undefined || !conn.scopes.includes('thread:read'))) {
      throw new RpcError('permission_denied','此设备无权更改对话工作方式。');
    }
    if (input.mentions !== undefined && (conn.restrictToThread !== undefined || !conn.scopes.includes('thread:read'))) {
      throw new RpcError('permission_denied', '无权引用其他线程');
    }
    return run(ctx, conn, { ...input, type: 'thread.send', commandId: commandIdOf(input, 'clientMessageId') });
  },
  'thread.steer': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'thread.steer', commandId: commandIdOf(input, 'clientMessageId') });
  },
  'thread.respond': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'thread.respond', commandId: commandIdOf(input, 'commandId') });
  },
  'thread.stop': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { threadId: input.threadId, type: 'thread.interrupt', commandId: commandIdOf(input, 'commandId') });
  },
  'thread.goal': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied','访客不能更改目标。');
    const p=recordOf(params);
    return run(ctx,conn,{type:'thread.goal',threadId:p.threadId,action:p.action,expectedVersion:p.expectedVersion,
      commandId:externalCommandId(textOf(p,'commandId',128))});
  },
  'thread.setMode': (ctx, conn, params) => {
    const input = recordOf(params);
    const commandId = commandIdOf(input, 'commandId');
    return run(ctx, conn, { threadId: input.threadId, mode: input.mode, type: 'thread.setMode', commandId }).then(
      (accepted): RpcResult<'thread.setMode'> => ({ ...accepted, mode: input.mode as PermissionMode }),
    );
  },
  'thread.archive': (ctx, conn, params) => {
    const input = recordOf(params);
    // 远程归档不能借本机的自动清理设置移除目录。
    const mayClean = !conn.transport && conn.sessionId === undefined && conn.restrictToThread === undefined &&
      conn.scopes.includes('thread:read');
    if (!mayClean && input.expectedCleanup !== undefined) throw new RpcError('permission_denied', '只能在本机选择归档清理策略');
    const keepWorktree = mayClean ? input.keepWorktree : true;
    return run(ctx, conn, { threadId: input.threadId, archived: input.archived, keepWorktree, expectedCleanup: input.expectedCleanup,
      type: 'thread.archive', commandId: commandIdOf(input, 'commandId') });
  },
  'thread.resize': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { threadId: input.threadId, cols: input.cols, rows: input.rows, type: 'thread.resize', commandId: randomUUID() });
  },
  'thread.pin': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { threadId: input.threadId, pinned: input.pinned, type: 'thread.pin', commandId: commandIdOf(input, 'commandId') });
  },
  'thread.retry': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { threadId: input.threadId, type: 'thread.retry', expectedLastSeq: input.expectedLastSeq,
      commandId: commandIdOf(input, 'commandId') });
  },
  'thread.followUp.cancel': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { threadId: input.threadId, type: 'thread.followUp.cancel', commandId: commandIdOf(input, 'commandId') });
  },

  'terminal.input': (ctx, conn, params) => {
    const input = recordOf(params);
    const threadId = thread(input);
    if (!hasAllScopes(conn.scopes, ['thread:write', 'terminal:operate'])) {
      throw new RpcError('permission_denied', '方法 terminal.input 需要作用域：thread:write、terminal:operate');
    }
    if (typeof input.data !== 'string' || input.data.length > 65536 || input.data.includes('\0')) invalid('data 不合法');
    ctx.orchestrator.terminalInput(threadId, input.data);
    return { accepted: true, commandId: randomUUID(), warning: null };
  },
  'terminal.snapshot': (ctx, _conn, params) => {
    const input = recordOf(params);
    if (input.terminalId !== undefined) return userSnapshot(ctx, _conn, input);
    const threadId = requireThread(ctx, thread(input));
    return ctx.orchestrator.output.snapshot(threadId, optionalInt(input, 'maxBytes', 1, 256 * 1024));
  },

  'checkpoint.list': (ctx, _conn, params) => {
    const threadId = requireThread(ctx, thread(params));
    const pending = pendingCheckpoint(ctx.orchestrator.store.db, threadId);
    const interrupted = pendingRestore(ctx.orchestrator.store.db, threadId);
    return {
      ...(interrupted ? { interrupted: { checkpointId: String(interrupted.target), backupId: String(interrupted.backup) } } : {}),
      ...(pending ? { pending: { turnId: pending.turnId, since: pending.since } } : {}),
      checkpoints: ctx.orchestrator.checkpoints(threadId).map((checkpoint) => ({
        ...checkpoint,
        threadId,
        isBase: false,
      })),
    };
  },
  'checkpoint.retry': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'checkpoint.retry', commandId: commandIdOf(input, 'commandId') });
  },
  'checkpoint.revert': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { ...input, type: 'checkpoint.revert', commandId: commandIdOf(input, 'commandId') });
  },

  'inbox.list': (ctx, conn, params) => {
    const input = recordOf(params ?? {});
    if (input.includeSnoozed !== undefined && typeof input.includeSnoozed !== 'boolean') invalid('includeSnoozed 必须是布尔值');
    if (input.kinds !== undefined && !Array.isArray(input.kinds)) invalid('kinds 必须是数组');
    const kinds = input.kinds as InboxKind[] | undefined;
    for (const kind of kinds ?? []) {
      if (!['approval', 'question', 'waiting', 'review', 'failed'].includes(kind)) invalid(`未知的待办类型：${String(kind)}`);
    }
    const projectRoot = optionalText(input, 'projectRoot', 4096);
    return ctx.orchestrator.inboxListing({
      includeSnoozed: input.includeSnoozed === true,
      ...(kinds === undefined ? {} : { kinds }),
      ...(projectRoot === undefined ? {} : { projectRoot }),
      // 访客链接只看得到被分享的那个线程的待办（FR-RMT-10）。
      ...(conn.restrictToThread === undefined ? {} : { threadId: conn.restrictToThread }),
    });
  },
  'inbox.resolve': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { itemId: input.itemId, response: input.response, type: 'inbox.respond', commandId: commandIdOf(input, 'commandId') });
  },
  'inbox.snooze': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { itemId: input.itemId, until: input.until, type: 'inbox.snooze', commandId: commandIdOf(input, 'commandId') });
  },
  'inbox.unsnooze': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { itemId: input.itemId, type: 'inbox.unsnooze', commandId: commandIdOf(input, 'commandId') });
  },
  'inbox.dismiss': (ctx, conn, params) => {
    const input = recordOf(params);
    return run(ctx, conn, { itemId: input.itemId, type: 'inbox.dismiss', commandId: commandIdOf(input, 'commandId') });
  },

  'settings.get': (ctx, conn) => ({ settings: settingsForConnection(conn, ctx.settings.get()), canCheckRule: true }),
  'settings.update': (ctx, conn, params) => {
    const input = recordOf(params);
    const { patch, expectedRule } = input;
    if (isRecord(patch) && Object.hasOwn(patch, 'telemetry')) localTelemetryOnly(conn);
    if (expectedRule !== undefined && !conn.scopes.includes('env:read')) {
      throw new RpcError('permission_denied', '核对线程规则需要读取环境的权限');
    }
    const result = ctx.settings.update(patch, optionalText(input, 'confirmToken', 128), expectedRule);
    if (!result.ok) {
      const data = result.code === 'confirmation_required' ? { confirmToken: result.confirmToken, summary: result.summary } : undefined;
      throw new RpcError(result.code, result.message, data);
    }
    return { settings: settingsForConnection(conn, result.settings) };
  },
};

/** hello 只公布确实已接入的方法，不把契约表当成实现清单。 */
export const IMPLEMENTED_METHODS: string[] = Object.keys(HANDLERS);

/** 处理一次远程调用。没握手、作用域不够、访客越界、参数不对都在这里挡住。 */
export async function dispatch(ctx: AppContext, conn: Connection, method: string, params: unknown): Promise<unknown> {
  // 还没握手的远程连接只能调白名单里的方法。网关在解析参数之前已经挡过一次，这里再挡一次，别的入口漏不掉。
  const waiting = conn.pending === true;
  if (waiting && !BOOTSTRAP_METHODS.has(method)) {
    throw new RpcError('unauthorized', '这条连接还没有完成握手，只能调用白名单里的方法');
  }
  const handler = (HANDLERS as Record<string, ((ctx: AppContext, conn: Connection, params: unknown) => unknown) | undefined>)[method];
  if (handler === undefined) {
    if (Object.hasOwn(METHOD_META, method)) {
      const meta = METHOD_META[method as RpcMethodName];
      if (!hasAllScopes(conn.scopes, meta.scopes)) throw new RpcError('permission_denied', `方法 ${method} 需要作用域：${meta.scopes.join('、')}`);
      throw new RpcError('not_implemented', `尚未接入：${method}`);
    }
    throw new RpcError('method_not_found', `未知方法：${method}`);
  }
  const meta = METHOD_META[method as Implemented];
  if (!hasAllScopes(conn.scopes, meta.scopes)) {
    throw new RpcError('permission_denied', `方法 ${method} 需要作用域：${meta.scopes.join('、')}`);
  }
  // 访客链接只能触及被分享的那一个线程（FR-RMT-10）。线程类方法逐个核对，不看它是否通过了套接字鉴权。
  if (meta.threadScoped && conn.restrictToThread !== undefined) {
    const target = targetThreadOf(ctx, params);
    if (target !== null && target !== conn.restrictToThread) {
      throw new RpcError('unauthorized', '访客链接只能查看被分享的那个线程');
    }
  }
  try {
    return await handler(ctx, conn, params);
  } catch (error) {
    // 鉴权包的失败码换成本协议的说法（forbidden → permission_denied 这类）。别处的错误不是鉴权错误，原样抛出。
    if (error instanceof AuthError) throw new RpcError(rpcCodeOfAuthError(error), error.message);
    throw error;
  }
}

/** 一条调用涉及的是哪个线程。带 threadId 的直接取；只带 itemId 的查出它所属的线程。 */
function targetThreadOf(ctx: AppContext, params: unknown): string | null {
  if (!isRecord(params)) return null;
  if (typeof params.threadId === 'string') return params.threadId;
  if (typeof params.itemId === 'string') {
    const item = ctx.orchestrator.store.getInboxItem(params.itemId);
    if (item !== null) return item.threadId;
    return ctx.orchestrator.inboxListing({ includeSnoozed: true }).items.find((candidate) => candidate.id === params.itemId)?.threadId ?? null;
  }
  return null;
}
