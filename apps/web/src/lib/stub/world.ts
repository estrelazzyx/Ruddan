/**
 * 内存打桩的共享状态与种子数据。只给各个功能目录里的打桩文件（stub.ts）使用；
 * 界面组件只能通过 transport.call 与 subscribe 读写数据，不要直接 import 这里。
 *
 * 形状就是契约 v1 的形状：种子里的线程、事件、待办与真实服务端发出来的一模一样，
 * 所以对着演示数据调通的界面，换成真实服务端不用再改。
 *
 * 本文件不依赖 React 和 DOM。相对路径 import 一律带扩展名。
 */
import type {
  ChangePackage,
  Checkpoint,
  DeviceInfo,
  DeviceRole,
  DiagnosticsReport,
  EnvStatus,
  EnvironmentSettings,
  InboxEntry,
  InboxKind,
  PairingGrantView,
  PermissionMode,
  PermissionOption,
  ProjectInfo,
  ProviderCapabilities,
  Scope,
  SessionInfo,
  ThreadEvent,
  ThreadEventPayload,
  ThreadSummary,
  UsageSummary,
  WorktreeInfo,
} from '../transport.ts';
import { seedChanges } from './seed-changes.ts';

const MINUTE = 60_000;

// ---------- 提供方（演示用的适配器表，相当于真实服务端的 provider.adapters） ----------

const ALL_MODES = ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as const satisfies readonly PermissionMode[];

/** 各家的能力声明。声明了什么界面就展示什么（DP-3）；终端型驱动不宣称任何结构化能力。 */
const CAPABILITIES: Record<'claude' | 'codex' | 'acp' | 'pty', ProviderCapabilities> = {
  claude: {
    permissionModes: ALL_MODES,
    detectsTurnEnds: true,
    structuredRequests: true,
    reportsUsage: true,
    supportsFork: true,
    supportsRollback: true,
    supportsImageInput: true,
    supportsResume: true,
    output: 'structured',
    supportsSteer: true,
    supportsQueue: true,
    supportsPlan: true,
    supportsSubagents: true,
  },
  codex: {
    permissionModes: ['supervised', 'auto', 'fullAccess'],
    detectsTurnEnds: true,
    structuredRequests: true,
    reportsUsage: true,
    supportsFork: false,
    supportsRollback: false,
    supportsImageInput: true,
    supportsResume: true,
    output: 'structured',
    supportsSteer: false,
    supportsQueue: true,
  },
  acp: {
    permissionModes: ['supervised', 'autoAcceptEdits'],
    detectsTurnEnds: true,
    structuredRequests: true,
    reportsUsage: false,
    supportsFork: false,
    supportsRollback: false,
    supportsImageInput: false,
    supportsResume: true,
    output: 'structured',
    supportsSteer: false,
    supportsQueue: true,
  },
  pty: {
    permissionModes: [],
    detectsTurnEnds: false,
    structuredRequests: false,
    reportsUsage: false,
    supportsFork: false,
    supportsRollback: false,
    supportsImageInput: false,
    supportsResume: false,
    output: 'terminal',
  },
};

/** 线程上显示的提供方名字。真实服务端由适配器登记或由用户给实例起名；不认识的适配器原样显示它的标识。 */
export function adapterLabel(id: string): string {
  const labels: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', acp: 'ACP', pty: 'zsh' };
  return labels[id] ?? id;
}

/** 演示里每个适配器默认启动的程序；新建线程的面板用它填默认值，用户可以改。 */
export const DEMO_COMMANDS: Record<string, string[]> = {
  claude: ['claude'],
  codex: ['codex'],
  acp: ['acp-agent'],
  pty: ['/bin/zsh', '-l'],
};

/** 审批卡上的三个选项：只允许一次、在本线程里一直允许、拒绝（FR-PRM-03）。选项 ID 由提供方定义，原样透传。 */
export const APPROVAL_OPTIONS: readonly PermissionOption[] = [
  { id: 'opt-allow', label: '允许一次', recommended: true, behavior: 'allow' },
  { id: 'opt-allow-session', label: '这个线程里都允许', behavior: 'allow' },
  { id: 'opt-reject', label: '拒绝', behavior: 'deny' },
];

export function defaultSettings(): EnvironmentSettings {
  return {
    defaultMode: 'supervised',
    keepAwake: false,
    networkAccess: false,
    newThreadsUseWorktree: false,
    worktreeCleanup: 'ask',
    keepDays: null,
    idleReclaimMs: 30 * MINUTE,
    notifications: {
      enabled: true,
      kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
      privacyMode: false,
      quietHours: { enabled: false, start: '22:00', end: '08:00' },
    },
    telemetry: { version: false, operatingSystem: false, usageCounts: false, featureUsage: false, crashReports: false },
  };
}

/**
 * 三个角色预设各自的作用域（FR-RMT-19），与服务端远程鉴权包里的预设逐项相同。
 * 改设置、管理配对、建访客链接、配置中继不在任何预设里，要在配对时显式授予。
 */
export const ROLE_SCOPES: Record<DeviceRole, readonly Scope[]> = {
  viewer: ['env:read', 'thread:read'],
  responder: ['env:read', 'thread:read', 'thread:write'],
  controller: ['env:read', 'provider:read', 'thread:read', 'thread:write', 'terminal:operate'],
};

// ---------- 打桩的共享状态 ----------

/** 一条请求被处理后的留痕：谁、在什么时候、答复了什么（FR-SEC-15）。 */
export interface StubResolution {
  optionId?: string;
  text?: string;
  by: string;
  at: number;
}

/** 待办在打桩里的内部记录：线上的 InboxEntry，加上处理结果与稍后处理的状态（这两样不进列表）。 */
export interface StubInboxRecord {
  entry: InboxEntry;
  snoozedUntil: number | null;
  resolvedAt: number | null;
  resolution: StubResolution | null;
}

export interface StubWorld {
  env: EnvStatus;
  adapters: { id: string; capabilities: ProviderCapabilities }[];
  projects: ProjectInfo[];
  threads: ThreadSummary[];
  /** 线程 id 到它的事件流。 */
  events: Record<string, ThreadEvent[]>;
  inbox: StubInboxRecord[];
  /** 收件箱的修订号：每有一次变化就加一，客户端拿它判断有没有漏掉变更。 */
  inboxRevision: number;
  checkpoints: Record<string, Checkpoint[]>;
  changePackages: Record<string, ChangePackage>;
  worktrees: WorktreeInfo[];
  settings: EnvironmentSettings;
  devices: DeviceInfo[];
  sessions: SessionInfo[];
  pairingCode: PairingGrantView | null;
  diagnostics: DiagnosticsReport;
  usage: UsageSummary;
}

// ---------- 种子数据 ----------

interface SeedThread {
  id: string;
  title: string;
  driver: keyof typeof CAPABILITIES;
  model: string | null;
  mode: PermissionMode;
  /** 项目标识；null 是临时线程。 */
  project: string | null;
  workspace: 'root' | 'worktree';
  branch: string | null;
  status: ThreadSummary['status'];
  reason: string | null;
  waitingFor: ThreadSummary['waitingFor'];
  openInboxCount: number;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
  /** 事件按顺序给出，不带序号；序号从 1 起按位置编。 */
  log: readonly [at: number, payload: ThreadEventPayload][];
}

function buildThread(env: EnvStatus, projects: readonly ProjectInfo[], seed: SeedThread): { thread: ThreadSummary; events: ThreadEvent[] } {
  const project = projects.find((candidate) => candidate.id === seed.project) ?? null;
  const events: ThreadEvent[] = seed.log.map(([at, payload], index) => ({ threadId: seed.id, seq: index + 1, at, payload }));
  const cwd = project
    ? seed.workspace === 'worktree'
      ? `${project.root}/.marina/worktrees/${seed.id}`
      : project.root
    : '/Users/dev';
  return {
    events,
    thread: {
      id: seed.id,
      projectId: project?.id ?? null,
      projectTitle: project?.title ?? null,
      environmentId: env.environmentId,
      environmentName: env.name,
      title: seed.title,
      provider: { instanceId: null, label: adapterLabel(seed.driver), model: seed.model, capabilities: CAPABILITIES[seed.driver] },
      driverId: seed.driver,
      mode: seed.mode,
      model: seed.model,
      command: DEMO_COMMANDS[seed.driver] ?? [seed.driver],
      cwd,
      workspace: seed.workspace,
      branch: seed.branch,
      status: seed.status,
      statusReason: seed.reason,
      // state / stateReason 是契约里保留的旧名，值必须与新名相同。
      state: seed.status,
      stateReason: seed.reason,
      waitingFor: seed.waitingFor,
      openInboxCount: seed.openInboxCount,
      isPinned: seed.pinned === true,
      isArchived: seed.archived === true,
      sessionAlive: seed.archived !== true && seed.status !== 'failed',
      createdAt: seed.createdAt,
      updatedAt: seed.updatedAt,
      lastSeq: events.length,
    },
  };
}

export function createSeedWorld(now: number = Date.now()): StubWorld {
  const at = (minutesAgo: number): number => now - minutesAgo * MINUTE;

  const env: EnvStatus = {
    environmentId: 'env-local',
    name: '这台 Mac',
    version: '0.0.1',
    protocol: 1,
    pid: 48213,
    startedAt: at(6_000),
    now,
    dataDir: '/Users/dev/Library/Application Support/marina',
    host: '127.0.0.1',
    port: 47100,
    networkAccess: true,
    remote: { port: 47101, urls: ['http://192.168.1.23:47101'] },
    workingDirectory: '/Users/dev/code',
  };

  const projects: ProjectInfo[] = [
    { id: 'proj-acme', title: 'acme-web', root: '/Users/dev/code/acme-web', createdAt: at(9_000), updatedAt: at(6) },
    { id: 'proj-api', title: 'acme-api', root: '/Users/dev/code/acme-api', createdAt: at(4_000), updatedAt: at(79) },
  ];

  const said = (messageId: string, text: string): ThreadEventPayload => ({ type: 'user.message', messageId, text, followUp: 'send' });
  const turn = (turnId: string): ThreadEventPayload => ({ type: 'turn.started', turnId });
  const says = (text: string): ThreadEventPayload => ({ type: 'text.delta', text });
  const call = (callId: string, name: string, summary: string, input: string | null): ThreadEventPayload => ({ type: 'tool.call', callId, name, summary, input });
  const done = (callId: string, summary: string, outputPreview: string | null, durationMs: number): ThreadEventPayload => ({ type: 'tool.result', callId, ok: true, summary, outputPreview, durationMs });
  const state = (status: ThreadSummary['status'], reason: string | null): ThreadEventPayload => ({ type: 'thread.state', status, reason });
  const usageEvent: ThreadEventPayload = { type: 'usage', inputTokens: 48_210, outputTokens: 3_120, contextUsedPct: 19 };

  const seeds: SeedThread[] = [
    {
      id: 'thr-login',
      title: '修复刷新后登录态丢失',
      driver: 'claude',
      model: 'sonnet',
      mode: 'supervised',
      project: 'proj-acme',
      workspace: 'worktree',
      branch: 'fix/login-session',
      status: 'waiting',
      reason: 'awaiting-answer',
      waitingFor: { reason: '等你回答一个问题', wakeSource: '你的回答' },
      openInboxCount: 1,
      pinned: true,
      createdAt: at(720),
      updatedAt: at(6),
      log: [
        [at(12), said('m-login', '用户反馈刷新页面后登录态丢失，排查并修复。')],
        [at(12), turn('turn-1')],
        [at(11), says('我先看一下会话是在哪里恢复的。')],
        [at(10), call('c1', 'search', '搜索 restoreSession 的调用点', 'pattern: restoreSession')],
        [at(9), done('c1', '找到 3 处调用', 'src/session/restore.ts:41\nsrc/app/bootstrap.ts:18\nsrc/app/bootstrap.ts:57', 320)],
        [at(8), call('c2', 'read', '读取 src/session/restore.ts', null)],
        [at(8), done('c2', '读取 120 行', 'export async function restoreSession() {\n  const raw = await storage.get(KEY);', 45)],
        [at(6), says('问题出在存储键名在迁移后变了。修复前确认一下：刷新后的会话恢复放在哪里？')],
        [at(6), { type: 'question', requestId: 'req-q1', summary: '刷新后的会话恢复放在哪里？', options: [{ id: 'opt-bootstrap', label: '沿用现有的 bootstrap 流程', recommended: true }, { id: 'opt-new', label: '新写一个恢复中间件' }], sourceName: null }],
        [at(6), state('waiting', 'awaiting-answer')],
        [at(6), usageEvent],
      ],
    },
    {
      id: 'thr-pagination',
      title: '给订单接口补分页',
      driver: 'codex',
      model: null,
      mode: 'supervised',
      project: 'proj-acme',
      workspace: 'worktree',
      branch: 'feat/orders-pagination',
      status: 'waiting',
      reason: 'awaiting-approval',
      waitingFor: { reason: '等你批准：npm test -- src/orders', wakeSource: '你的批准' },
      openInboxCount: 1,
      createdAt: at(41),
      updatedAt: at(3),
      log: [
        [at(40), said('m-pagination', '给订单列表接口补上分页参数，并加测试。')],
        [at(40), turn('turn-1')],
        [at(38), call('c1', 'edit', '修改 src/orders/handler.ts', null)],
        [at(38), done('c1', '新增 24 行，删除 6 行', null, 90)],
        [at(38), call('c2', 'edit', '新增 src/orders/handler.test.ts', null)],
        [at(37), done('c2', '新增 61 行', null, 70)],
        [at(3), { type: 'permission.request', requestId: 'req-p1', summary: '运行测试：npm test -- src/orders', options: [...APPROVAL_OPTIONS], command: ['npm', 'test', '--', 'src/orders'], paths: null, sourceName: null }],
        [at(3), state('waiting', 'awaiting-approval')],
      ],
    },
    {
      id: 'thr-csv-export',
      title: '重构导出为 CSV 的工具函数',
      driver: 'claude',
      model: 'opus',
      mode: 'supervised',
      project: 'proj-api',
      workspace: 'worktree',
      branch: 'refactor/csv-export',
      status: 'ready',
      reason: 'evidence-passed',
      waitingFor: null,
      openInboxCount: 1,
      createdAt: at(180),
      updatedAt: at(129),
      log: [
        [at(150), said('m-csv', '重构导出为 CSV 的工具函数，补上类型。')],
        [at(150), turn('turn-1')],
        [at(140), call('c1', 'edit', '修改 src/export.ts', null)],
        [at(140), done('c1', '新增 18 行，删除 9 行', null, 110)],
        [at(135), call('c2', 'edit', '新增 src/export.test.ts', null)],
        [at(135), done('c2', '新增 27 行', null, 60)],
        [at(130), { type: 'checkpoint.saved', checkpointId: 'cp-t3-2', turnId: 'turn-1' }],
        [at(130), { type: 'turn.end', turnId: 'turn-1', reason: 'completed' }],
        [at(129), usageEvent],
        [at(129), state('ready', 'evidence-passed')],
      ],
    },
    {
      id: 'thr-deps',
      title: '升级依赖并修复类型错误',
      driver: 'acp',
      model: null,
      mode: 'supervised',
      project: 'proj-api',
      workspace: 'root',
      branch: null,
      status: 'readyUnverified',
      reason: 'evidence-failed',
      waitingFor: null,
      openInboxCount: 1,
      createdAt: at(95),
      updatedAt: at(79),
      log: [
        [at(90), said('m-deps', '把依赖升级到最新的小版本，并修复由此产生的类型错误。')],
        [at(90), turn('turn-1')],
        [at(85), call('c1', 'edit', '修改 package.json 与锁文件', null)],
        [at(85), done('c1', '升级 7 个依赖', null, 2400)],
        [at(80), { type: 'checkpoint.saved', checkpointId: 'cp-t4-1', turnId: 'turn-1' }],
        [at(80), { type: 'turn.end', turnId: 'turn-1', reason: 'completed' }],
        [at(79), state('readyUnverified', 'evidence-failed')],
      ],
    },
    {
      id: 'thr-migrate',
      title: '给会话表加审计字段',
      driver: 'codex',
      model: null,
      mode: 'supervised',
      project: 'proj-acme',
      workspace: 'worktree',
      branch: 'feat/audit-columns',
      status: 'failed',
      reason: 'exited:1',
      waitingFor: null,
      openInboxCount: 1,
      createdAt: at(55),
      updatedAt: at(18),
      log: [
        [at(20), said('m-migrate', '给会话表加上审计字段，写迁移脚本。')],
        [at(20), turn('turn-1')],
        [at(18), { type: 'error', message: '智能体的会话异常退出（退出码 1）' }],
        [at(18), { type: 'turn.end', turnId: 'turn-1', reason: 'error' }],
        [at(18), state('failed', 'exited:1')],
      ],
    },
    {
      // 没有绑定唤醒源的等待：等太久之后升级成一条待办，提醒人回来看（FR-INB-10）。
      id: 'thr-ci',
      title: '修 flaky 的集成测试',
      driver: 'pty',
      model: null,
      mode: 'supervised',
      project: 'proj-api',
      workspace: 'root',
      branch: null,
      status: 'waiting',
      reason: 'waiting-ci',
      waitingFor: { reason: '等待 CI 完成', wakeSource: null },
      openInboxCount: 1,
      createdAt: at(300),
      updatedAt: at(140),
      log: [
        [at(150), said('m-ci', '修 flaky 的集成测试，等 CI 结果出来再继续。')],
        [at(150), turn('turn-1')],
        [at(140), state('waiting', 'waiting-ci')],
      ],
    },
    {
      id: 'thr-docs',
      title: '整理 README 的安装步骤',
      driver: 'claude',
      model: 'sonnet',
      mode: 'supervised',
      project: 'proj-acme',
      workspace: 'worktree',
      branch: 'docs/install',
      status: 'ready',
      reason: 'merged',
      waitingFor: null,
      openInboxCount: 0,
      archived: true,
      createdAt: at(2_880),
      updatedAt: at(2_800),
      log: [[at(2_880), said('m-docs', '整理 README 的安装步骤。')]],
    },
  ];

  const built = seeds.map((seed) => buildThread(env, projects, seed));
  const threads = built.map((entry) => entry.thread);
  const events: Record<string, ThreadEvent[]> = {};
  for (const entry of built) events[entry.thread.id] = entry.events;
  const titleOf = (threadId: string): string => threads.find((thread) => thread.id === threadId)?.title ?? '';
  const rootOf = (threadId: string): string | null => {
    const thread = threads.find((candidate) => candidate.id === threadId);
    return projects.find((project) => project.id === thread?.projectId)?.root ?? null;
  };

  const item = (entry: Omit<InboxEntry, 'threadTitle' | 'projectRoot' | 'environmentId' | 'waitedMs' | 'snoozedUntil'>): StubInboxRecord => ({
    entry: {
      ...entry,
      threadTitle: titleOf(entry.threadId),
      projectRoot: rootOf(entry.threadId),
      environmentId: env.environmentId,
      waitedMs: 0,
      snoozedUntil: null,
    },
    snoozedUntil: null,
    resolvedAt: null,
    resolution: null,
  });

  const inbox: StubInboxRecord[] = [
    item({
      id: 'in-approval-1',
      kind: 'approval',
      threadId: 'thr-pagination',
      requestId: 'req-p1',
      summary: '运行测试：npm test -- src/orders',
      createdAt: at(3),
      action: 'respond',
      command: ['npm', 'test', '--', 'src/orders'],
      paths: null,
      options: [...APPROVAL_OPTIONS],
      recommendedOptionId: 'opt-allow',
      agentName: null,
    }),
    item({
      id: 'in-failure-1',
      kind: 'failed',
      threadId: 'thr-migrate',
      summary: '线程失败：智能体的会话异常退出（退出码 1）',
      createdAt: at(18),
      action: 'retry',
      command: null,
      paths: null,
      options: null,
      recommendedOptionId: null,
      agentName: null,
    }),
    item({
      id: 'in-question-1',
      kind: 'question',
      threadId: 'thr-login',
      requestId: 'req-q1',
      summary: '刷新后的会话恢复放在哪里？',
      createdAt: at(6),
      action: 'respond',
      command: null,
      paths: null,
      options: [
        { id: 'opt-bootstrap', label: '沿用现有的 bootstrap 流程', recommended: true },
        { id: 'opt-new', label: '新写一个恢复中间件' },
      ],
      recommendedOptionId: 'opt-bootstrap',
      agentName: null,
    }),
    item({
      id: 'in-waiting-1',
      kind: 'waiting',
      threadId: 'thr-ci',
      summary: '等了 2 小时没人管：线程在等 CI 完成',
      createdAt: at(110),
      action: 'open',
      command: null,
      paths: null,
      options: null,
      recommendedOptionId: null,
      agentName: null,
    }),
    item({
      id: 'in-review-1',
      kind: 'review',
      threadId: 'thr-csv-export',
      summary: '线程已就绪，验证通过（2 项检查，41 秒）',
      createdAt: at(129),
      action: 'review',
      command: null,
      paths: null,
      options: null,
      recommendedOptionId: null,
      agentName: null,
    }),
    item({
      id: 'in-review-2',
      kind: 'review',
      threadId: 'thr-deps',
      summary: '线程已就绪，但验证没通过：tsc 报 3 个类型错误',
      createdAt: at(79),
      action: 'review',
      command: null,
      paths: null,
      options: null,
      recommendedOptionId: null,
      agentName: null,
    }),
  ];

  const checkpoints: Record<string, Checkpoint[]> = {
    'thr-login': [{ id: 'cp-t1-0', seq: 1, threadId: 'thr-login', turnId: null, label: '起点', createdAt: at(720), isBase: true }],
    'thr-pagination': [
      { id: 'cp-t2-0', seq: 1, threadId: 'thr-pagination', turnId: null, label: '起点', createdAt: at(41), isBase: true },
      { id: 'cp-t2-1', seq: 2, threadId: 'thr-pagination', turnId: 'turn-1', label: '第 1 回合', createdAt: at(37), isBase: false },
    ],
    'thr-csv-export': [
      { id: 'cp-t3-0', seq: 1, threadId: 'thr-csv-export', turnId: null, label: '起点', createdAt: at(180), isBase: true },
      { id: 'cp-t3-1', seq: 2, threadId: 'thr-csv-export', turnId: 'turn-1', label: '第 1 回合（修改 export.ts）', createdAt: at(140), isBase: false },
      { id: 'cp-t3-2', seq: 3, threadId: 'thr-csv-export', turnId: 'turn-1', label: '第 1 回合（加测试）', createdAt: at(130), isBase: false },
    ],
    'thr-deps': [
      { id: 'cp-t4-0', seq: 1, threadId: 'thr-deps', turnId: null, label: '起点', createdAt: at(95), isBase: true },
      { id: 'cp-t4-1', seq: 2, threadId: 'thr-deps', turnId: 'turn-1', label: '第 1 回合', createdAt: at(80), isBase: false },
    ],
  };

  const worktrees: WorktreeInfo[] = [
    { threadId: 'thr-login', threadTitle: '修复刷新后登录态丢失', path: '/Users/dev/code/acme-web/.marina/worktrees/thr-login', branch: 'fix/login-session', baseBranch: 'main', diskBytes: 412_000_000, status: 'active', prUrl: null },
    { threadId: 'thr-pagination', threadTitle: '给订单接口补分页', path: '/Users/dev/code/acme-web/.marina/worktrees/thr-pagination', branch: 'feat/orders-pagination', baseBranch: 'main', diskBytes: 398_000_000, status: 'active', prUrl: null },
    { threadId: 'thr-csv-export', threadTitle: '重构导出为 CSV 的工具函数', path: '/Users/dev/code/acme-api/.marina/worktrees/thr-csv-export', branch: 'refactor/csv-export', baseBranch: 'main', diskBytes: 255_000_000, status: 'active', prUrl: null },
    { threadId: 'thr-migrate', threadTitle: '给会话表加审计字段', path: '/Users/dev/code/acme-web/.marina/worktrees/thr-migrate', branch: 'feat/audit-columns', baseBranch: 'main', diskBytes: 371_000_000, status: 'active', prUrl: null },
    { threadId: 'thr-docs', threadTitle: '整理 README 的安装步骤', path: '/Users/dev/code/acme-web/.marina/worktrees/thr-docs', branch: 'docs/install', baseBranch: 'main', diskBytes: 387_000_000, status: 'merged', prUrl: 'https://example.invalid/acme/acme-web/pull/412' },
  ];

  // 本机回环连接不是“已配对的设备”，所以这里没有它。设备名是对方自报的，只用来给人看。
  const devices: DeviceInfo[] = [
    { id: 'dev-phone', name: '我的手机', role: 'responder', grantedScopes: [...ROLE_SCOPES.responder], scopes: [...ROLE_SCOPES.responder], state: 'active', minTransport: 'loopback', createdAt: at(9_000), lastSeenAt: at(25), revokedAt: null },
    { id: 'dev-tablet', name: '一台新设备（Pixel）', role: 'viewer', grantedScopes: [...ROLE_SCOPES.viewer], scopes: [...ROLE_SCOPES.viewer], state: 'pending', minTransport: 'tls', createdAt: at(2), lastSeenAt: null, revokedAt: null },
    { id: 'dev-laptop', name: '旧笔记本', role: 'controller', grantedScopes: [...ROLE_SCOPES.controller], scopes: [...ROLE_SCOPES.controller], state: 'revoked', minTransport: 'tls', createdAt: at(50_000), lastSeenAt: at(4_300), revokedAt: at(4_200) },
  ];

  const sessions: SessionInfo[] = [
    { id: 'ses-phone', kind: 'device', deviceId: 'dev-phone', scopes: [...ROLE_SCOPES.responder], guestThreadId: null, createdAt: at(9_000), lastActiveAt: at(25), idleExpiresAt: now + 29 * 24 * 60 * MINUTE, revokedAt: null },
    // 一条还开着的访客链接：只能读被分享的那一个线程（FR-RMT-10）。
    { id: 'ses-guest-1', kind: 'guest', deviceId: null, scopes: ['thread:read'], guestThreadId: 'thr-csv-export', createdAt: at(35), lastActiveAt: at(35), idleExpiresAt: now + 24 * 60 * MINUTE, revokedAt: null },
  ];

  const diagnostics: DiagnosticsReport = {
    generatedAt: at(4),
    stages: [
      { id: 'host', label: '主机与电源', status: 'ok', detail: '主机在线，接通电源', fix: null },
      { id: 'service', label: 'Ruddan 服务', status: 'ok', detail: '服务端 0.0.1，进程 48213', fix: null },
      { id: 'lan', label: '局域网可达性', status: 'ok', detail: '192.168.1.23:6768 可达', fix: null },
      { id: 'dns', label: '域名解析', status: 'ok', detail: '正常', fix: null },
      { id: 'clock', label: '时钟偏差', status: 'failed', detail: '与对端相差 91 秒，超过 30 秒上限', fix: '开启系统“自动设置时间”，然后在两台设备上重新运行诊断。' },
      { id: 'creds', label: '凭据一致性', status: 'skipped', detail: '前一阶段失败，未检查', fix: null },
    ],
    providers: [
      { binary: 'claude', status: 'found', path: '/opt/homebrew/bin/claude', version: '2.1.4', loginState: 'unknown' },
      { binary: 'codex', status: 'notOnServicePath', path: '/Users/dev/.local/bin/codex' },
      { binary: 'acp-agent', status: 'notInstalled' },
    ],
    recentErrors: [
      { at: at(14), message: 'provider: 会话异常退出（退出码 1）' },
      { at: at(61), message: 'workspace: 创建工作树失败：磁盘空间不足' },
    ],
  };

  const usage: UsageSummary = {
    byProvider: [
      { label: 'Claude Code', model: 'sonnet', inputTokens: 1_250_000, outputTokens: 96_000, estCostUsd: 21.4 },
      { label: 'Claude Code', model: 'opus', inputTokens: 410_000, outputTokens: 38_000, estCostUsd: 18.1 },
      { label: 'Codex', model: 'codex', inputTokens: 640_000, outputTokens: 71_000, estCostUsd: 9.7 },
    ],
    limits: [
      { label: 'Claude Code · 5 小时窗口', usedPct: 62, resetAt: now + 42 * MINUTE },
      { label: 'Claude Code · 每周', usedPct: 31, resetAt: now + 2_900 * MINUTE },
      { label: 'Codex · 每周', usedPct: 78, resetAt: now + 1_150 * MINUTE },
    ],
  };

  return {
    env,
    adapters: Object.entries(CAPABILITIES).map(([id, capabilities]) => ({ id, capabilities })),
    projects,
    threads,
    events,
    inbox,
    inboxRevision: 6,
    checkpoints,
    changePackages: seedChanges(at),
    worktrees,
    // 演示环境开着网络访问，与上面的 env 一致，「共享与访问」页才看得到链接与二维码。
    settings: { ...defaultSettings(), networkAccess: true },
    devices,
    sessions,
    pairingCode: null,
    diagnostics,
    usage,
  };
}

/** 首屏上各类待办的先后：要答复的在前，只是提醒人回来看的在后（与服务端收件箱投影的次序一致）。 */
export const INBOX_KIND_ORDER: readonly InboxKind[] = ['approval', 'failed', 'question', 'waiting', 'review'];
