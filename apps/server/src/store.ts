import { indexActivity, initActivity } from './activity/index.ts';
import { basename } from 'node:path';
import type {
  CommandReceipt,
  EventEnvelope,
  EventPayload,
  PermissionMode,
  PermissionOption,
  ProviderCapabilities,
  InboxKind,
  ThreadState,
  ThreadSummary,
} from '@marina/contracts';
import type { Db } from './db.ts';

/** 数据库内部的请求记录；对外映射成 InboxEntry，已处理的记录保留作审计。 */
export interface InboxItem {
  id: string;
  threadId: string;
  requestId: string;
  kind: InboxKind;
  summary: string;
  options: PermissionOption[] | null;
  createdAt: number;
  resolvedAt: number | null;
  resolution: string | null;
  detail?: { command: string[] | null; paths: string[] | null; agentName: string | null; recommendedOptionId: string | null };
}

/** 驱动没有登记时的能力声明：什么都不支持。线程记录里先放它，对外时换成驱动的真实声明。 */
export const UNKNOWN_CAPABILITIES: ProviderCapabilities = {
  permissionModes: [], detectsTurnEnds: false, structuredRequests: false,
  reportsUsage: false, supportsFork: false, supportsRollback: false,
  supportsImageInput: false, supportsResume: false, output: 'terminal',
};

/**
 * 提交后才执行的副作用（DP-6）。每个副作用都绑定在某个线程的会话上，
 * 所以会话丢了（例如服务重启）之后，残留的副作用一律作废，不重放。
 */
export type Effect =
  | { type: 'startTerminal' }
  | { type: 'send'; startedSeq?: number; plan?: true; scheduled?: true; requireResume?: true; model?: string; images?: { mediaType: string; data: string }[]; text: string; messageId?: string; otherLetterIds?: string[] }
  | { type: 'respond'; requestId: string; response: { optionId: string } | { text: string } }
  | { type: 'interrupt' }
  | { type: 'resize'; cols: number; rows: number }
  /** 让活着的会话按新模式运行。驱动做不到即时切换时什么都不做，这一点在建命令时已经告诉过用户。 */
  | { type: 'setMode'; mode: PermissionMode }
  | { type: 'kill' };

export interface EffectCompletion { id: number; status: EffectStatus; lastError: string | null }

export type EffectStatus = 'pending' | 'done' | 'failed' | 'voided';

export interface EffectRow {
  id: number;
  threadId: string;
  effect: Effect;
  status: EffectStatus;
  lastError: string | null;
}

export interface NewThread {
  issue?: string;
  id: string;
  title: string;
  driverId: string;
  command: string[];
  cwd: string;
  env: Record<string, string> | null;
  /** 运行模式。建线程时已经按提供方真正支持的档解析过。 */
  mode: PermissionMode;
  /** 直接跑在项目目录里，还是跑在自己的工作树里。 */
  workspace: 'root' | 'worktree';
  /** 项目根目录；临时线程为 null。项目的标识就是它。 */
  projectRoot: string | null;
  providerInstanceId: string | null;
  model: string | null;
  effort?: string;
  now: number;
}

/** 启动会话所需的信息。env 可能含密钥，所以不放进对外的 ThreadSummary。 */
export interface ThreadSpec {
  providerInstanceId?: string | null;
  id: string;
  driverId: string;
  command: string[];
  cwd: string;
  env: Record<string, string> | null;
  mode: PermissionMode;
  model: string | null;
  effort?: string;
  /** 提供方自己的会话标识。续接之前的对话时原样带回；没有或提供方不支持续接时为 null。 */
  resumeSessionId: string | null;
}

interface ThreadRow {
  id: string;
  title: string;
  driver_id: string;
  command: string;
  cwd: string;
  env: string | null;
  state: ThreadState;
  state_reason: string | null;
  archived: number;
  created_at: number;
  updated_at: number;
  last_seq: number;
  project_root: string | null;
  provider_instance_id: string | null;
  model: string | null;
  reasoning_effort: string | null;
  mode: string;
  workspace: string;
  turn_count: number;
  resume_session_id: string | null;
}

interface InboxRow {
  id: string;
  thread_id: string;
  request_id: string;
  kind: InboxKind;
  summary: string;
  options: string | null;
  created_at: number;
  resolved_at: number | null;
  resolution: string | null;
  detail: string | null;
}

interface EventRow {
  seq: number;
  at: number;
  payload: string;
}

interface EffectRowDb {
  id: number;
  thread_id: string;
  effect: string;
  status: EffectStatus;
  last_error: string | null;
}

const THREAD_SELECT = `SELECT t.*, s.last_seq AS last_seq FROM threads t JOIN streams s ON s.id = t.id`;
const INBOX_SELECT = 'SELECT * FROM inbox_items';

function toSummary(row: ThreadRow): ThreadSummary {
  const projectRoot = row.project_root;
  return {
    id: row.id,
    projectId: projectRoot,
    projectTitle: projectRoot === null ? null : basename(projectRoot) || projectRoot,
    environmentId: '', environmentName: '',
    provider: {
      instanceId: row.provider_instance_id,
      label: row.provider_instance_id ?? row.driver_id,
      model: row.model,
      capabilities: UNKNOWN_CAPABILITIES,
    },
    ...(row.reasoning_effort ? { effort: row.reasoning_effort } : {}),
    model: row.model, mode: row.mode as PermissionMode, workspace: row.workspace === 'worktree' ? 'worktree' : 'root', branch: null,
    status: row.state, statusReason: row.state_reason,
    waitingFor: row.state === 'waiting' ? { reason: row.state_reason ?? '', wakeSource: null } : null,
    openInboxCount: 0, isPinned: false, isArchived: row.archived === 1,
    title: row.title,
    driverId: row.driver_id,
    command: JSON.parse(row.command) as string[],
    cwd: row.cwd,
    // 会话是否活着只有本进程知道，由调用方补上。
    sessionAlive: false,
    state: row.state,
    stateReason: row.state_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeq: row.last_seq,
  };
}

function toInboxItem(row: InboxRow): InboxItem {
  return {
    id: row.id,
    threadId: row.thread_id,
    requestId: row.request_id,
    kind: row.kind,
    summary: row.summary,
    options: row.options === null ? null : (JSON.parse(row.options) as { id: string; label: string }[]),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
    ...(row.detail === null ? {} : { detail: JSON.parse(row.detail) as InboxItem['detail'] }),
  };
}

function toEvent(threadId: string, row: EventRow): EventEnvelope {
  return { threadId, seq: row.seq, at: row.at, payload: JSON.parse(row.payload) as EventPayload };
}

function toEffect(row: EffectRowDb): EffectRow {
  return {
    id: row.id,
    threadId: row.thread_id,
    effect: JSON.parse(row.effect) as Effect,
    status: row.status,
    lastError: row.last_error,
  };
}

/**
 * 状态库。读方法随时可用；写方法只能通过 transaction() 拿到的 Tx 调用，
 * 这样“事件、投影、回执、待执行副作用在同一个事务里提交”就是结构上保证的（DP-6）。
 */
export class Store {
  readonly db: Db;
  private depth = 0;

  constructor(db: Db) {
    this.db = db;
    db.migrate();
    initActivity(db);
    db.ensureSchema('thread-issues', [`
      CREATE TABLE thread_issues (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        PRIMARY KEY(thread_id,url)
      )
    `]);
    db.ensureSchema('thread-pr', [`
      CREATE TABLE thread_pr (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id),
        pr TEXT NOT NULL
      )
    `]);
    db.ensureSchema('review-turn', [`
      CREATE TABLE review_turn (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id),
        turn INTEGER NOT NULL,
        start_tree TEXT NOT NULL,
        start_head TEXT,
        end_tree TEXT,
        end_head TEXT
      )
    `]);
    db.ensureSchema('review-comments', [`
      CREATE TABLE review_annotations (
        thread_id TEXT NOT NULL REFERENCES threads(id),
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        anchor TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(thread_id, scope, id),
        UNIQUE(thread_id, scope, command_id)
      )
    `]);
    db.ensureSchema('thread-work', [`
      CREATE TABLE thread_work (
        thread TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        goal TEXT, plan_id TEXT, plan_seq INTEGER, ready INTEGER NOT NULL DEFAULT 0
      )
    `]);
    db.ensureSchema('plan-evidence', [
      'ALTER TABLE thread_work ADD COLUMN plan_body TEXT',
      'ALTER TABLE thread_work ADD COLUMN exit_request TEXT',
    ]);
    db.ensureSchema('thread-effort', ['ALTER TABLE threads ADD COLUMN reasoning_effort TEXT']);
    db.ensureSchema('request-details', ['ALTER TABLE inbox_items ADD COLUMN detail TEXT']);
  }

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  transaction<T>(fn: (tx: Tx) => T): T {
    return this.db.transaction(() => {
      this.depth += 1;
      try {
        return fn(new Tx(this));
      } finally {
        this.depth -= 1;
      }
    });
  }

  getThread(id: string): ThreadSummary | null {
    const row = this.db.raw.prepare(`${THREAD_SELECT} WHERE t.id = ?`).get(id) as ThreadRow | undefined;
    return row === undefined ? null : toSummary(row);
  }

  isArchived(id: string): boolean {
    const row = this.db.raw.prepare('SELECT archived FROM threads WHERE id = ?').get(id) as
      | { archived: number }
      | undefined;
    return row !== undefined && row.archived === 1;
  }

  getThreadSpec(id: string): ThreadSpec | null {
    const row = this.db.raw
      .prepare('SELECT id, driver_id, provider_instance_id, command, cwd, env, mode, model, reasoning_effort, resume_session_id FROM threads WHERE id = ?')
      .get(id) as
      | { id: string; driver_id: string; provider_instance_id: string | null; command: string; cwd: string; env: string | null; mode: string; model: string | null; reasoning_effort: string | null; resume_session_id: string | null }
      | undefined;
    if (row === undefined) return null;
    return {
      id: row.id,
      driverId: row.driver_id,
      ...(row.provider_instance_id ? { providerInstanceId: row.provider_instance_id } : {}),
      command: JSON.parse(row.command) as string[],
      cwd: row.cwd,
      env: row.env === null ? null : (JSON.parse(row.env) as Record<string, string>),
      mode: row.mode as PermissionMode,
      model: row.model,
      ...(row.reasoning_effort ? { effort: row.reasoning_effort } : {}),
      resumeSessionId: row.resume_session_id,
    };
  }

  listThreads(options: { includeArchived?: boolean } = {}): ThreadSummary[] {
    const sql =
      options.includeArchived === true
        ? `${THREAD_SELECT} ORDER BY t.updated_at DESC, t.id`
        : `${THREAD_SELECT} WHERE t.archived = 0 ORDER BY t.updated_at DESC, t.id`;
    const rows = this.db.raw.prepare(sql).all() as unknown as ThreadRow[];
    return rows.map(toSummary);
  }

  getInboxItem(id: string): InboxItem | null {
    const row = this.db.raw.prepare(`${INBOX_SELECT} WHERE id = ?`).get(id) as InboxRow | undefined;
    return row === undefined ? null : toInboxItem(row);
  }

  listOpenInboxItems(threadId?: string): InboxItem[] {
    const rows =
      threadId === undefined
        ? (this.db.raw
            .prepare(`${INBOX_SELECT} WHERE resolved_at IS NULL ORDER BY created_at, id`)
            .all() as unknown as InboxRow[])
        : (this.db.raw
            .prepare(`${INBOX_SELECT} WHERE resolved_at IS NULL AND thread_id = ? ORDER BY created_at, id`)
            .all(threadId) as unknown as InboxRow[]);
    return rows.map(toInboxItem);
  }

  /** 每个线程各有几条未处理的请求类待办。一条查询算完，给线程列表用。 */
  openInboxCounts(): Map<string, number> {
    const rows = this.db.raw
      .prepare('SELECT thread_id, COUNT(*) AS n FROM inbox_items WHERE resolved_at IS NULL GROUP BY thread_id')
      .all() as unknown as { thread_id: string; n: number }[];
    return new Map(rows.map((row) => [row.thread_id, row.n]));
  }

  /** 事件总数。它不是收件箱的修订号，只用来给诊断一个“库有多大”的数。 */
  get revision(): number {
    return (this.db.raw.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  }

  getReceipt(commandId: string): CommandReceipt | null {
    const row = this.db.raw
      .prepare('SELECT receipt FROM command_receipts WHERE command_id = ?')
      .get(commandId) as { receipt: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.receipt) as CommandReceipt);
  }

  listPendingEffects(): EffectRow[] {
    const rows = this.db.raw
      .prepare('SELECT id, thread_id, effect, status, last_error FROM outbox_effects WHERE status = ? ORDER BY id')
      .all('pending') as unknown as EffectRowDb[];
    return rows.map(toEffect);
  }

  /** 从 fromSeq 起（含）按序号升序返回，最多 limit 条。 */
  readEvents(threadId: string, fromSeq: number, limit: number): EventEnvelope[] {
    const rows = this.db.raw
      .prepare('SELECT seq, at, payload FROM events WHERE stream_id = ? AND seq >= ? ORDER BY seq LIMIT ?')
      .all(threadId, fromSeq, limit) as unknown as EventRow[];
    return rows.map((row) => toEvent(threadId, row));
  }
}

/** 只在事务内存在。离开 transaction() 回调后不得再使用。 */
export class Tx {
  private readonly db: Db;

  constructor(store: Store) {
    this.db = store.db;
  }

  appendEvent(threadId: string, payload: EventPayload, at: number): EventEnvelope {
    const stream = this.db.raw.prepare('SELECT last_seq FROM streams WHERE id = ?').get(threadId) as
      | { last_seq: number }
      | undefined;
    if (stream === undefined) throw new Error(`unknown stream: ${threadId}`);
    const seq = stream.last_seq + 1;
    this.db.raw
      .prepare('INSERT INTO events (stream_id, seq, at, payload) VALUES (?, ?, ?, ?)')
      .run(threadId, seq, at, JSON.stringify(payload));
    if (payload.type === 'checkpoint.reverted') this.db.raw.prepare('DELETE FROM thread_work WHERE thread=?').run(threadId);
    // 异常退出不能留下未完成的可执行计划。检查点补存期间保留本轮，直到确认成功。
    if (payload.type === 'thread.state' && (payload.status === 'idle' || payload.status === 'failed') &&
      payload.reason !== 'checkpoint-failed') {
      this.db.raw.prepare('UPDATE thread_work SET plan_id=NULL, plan_seq=NULL, exit_request=NULL, plan_body=NULL WHERE thread=? AND ready=0 AND plan_id IS NOT NULL').run(threadId);
    }
    indexActivity(this.db, threadId, seq, at, payload);
    this.db.raw.prepare('UPDATE streams SET last_seq = ? WHERE id = ?').run(seq, threadId);
    this.db.raw.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(at, threadId);
    return { threadId, seq, at, payload };
  }

  insertThread(thread: NewThread): EventEnvelope {
    this.db.raw.prepare('INSERT INTO streams (id, last_seq) VALUES (?, 0)').run(thread.id);
    this.db.raw
      .prepare(
        `INSERT INTO threads
           (id, title, driver_id, command, cwd, env, state, state_reason, archived, created_at, updated_at,
            mode, workspace, project_root, provider_instance_id, model, reasoning_effort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread.id,
        thread.title,
        thread.driverId,
        JSON.stringify(thread.command),
        thread.cwd,
        thread.env === null ? null : JSON.stringify(thread.env),
        'idle',
        null,
        thread.now,
        thread.now,
        thread.mode,
        thread.workspace,
        thread.projectRoot,
        thread.providerInstanceId,
        thread.model,
        thread.effort ?? null,
      );
    if (thread.issue) this.db.raw.prepare('INSERT INTO thread_issues(thread_id,url) VALUES(?,?)').run(thread.id, thread.issue);
    return this.appendEvent(thread.id, { type: 'thread.created', title: thread.title }, thread.now);
  }

  updateThreadState(threadId: string, state: ThreadState, reason: string | null, at: number): void {
    this.db.raw
      .prepare('UPDATE threads SET state = ?, state_reason = ?, updated_at = ? WHERE id = ?')
      .run(state, reason, at, threadId);
  }

  setArchived(threadId: string, archived: boolean, at: number): void {
    this.db.raw.prepare('UPDATE threads SET archived = ?, updated_at = ? WHERE id = ?').run(archived ? 1 : 0, at, threadId);
  }

  updateThreadMode(threadId: string, mode: PermissionMode, at: number): void {
    this.db.raw.prepare('UPDATE threads SET mode = ?, updated_at = ? WHERE id = ?').run(mode, at, threadId);
  }

  /** 开始新一轮：轮次加一，返回新的轮次号（从 1 开始）。 */
  nextTurn(threadId: string): number {
    this.db.raw.prepare('UPDATE threads SET turn_count = turn_count + 1 WHERE id = ?').run(threadId);
    const row = this.db.raw.prepare('SELECT turn_count FROM threads WHERE id = ?').get(threadId) as { turn_count: number } | undefined;
    return row?.turn_count ?? 1;
  }

  setThreadModel(threadId: string, model: string): void {
    this.db.raw.prepare('UPDATE threads SET model = ? WHERE id = ?').run(model, threadId);
  }

  setThreadEffort(threadId: string, effort?: string): void {
    this.db.raw.prepare('UPDATE threads SET reasoning_effort = ? WHERE id = ?').run(effort ?? null, threadId);
  }

  /** 与本次切换的用户消息、首轮效果和回执在同一个事务中提交。 */
  setProvider(spec: ThreadSpec): void {
    const result = this.db.raw.prepare(
      'UPDATE threads SET driver_id=?,provider_instance_id=?,command=?,env=?,mode=?,model=?,reasoning_effort=?,resume_session_id=? WHERE id=?'
    ).run(spec.driverId, spec.providerInstanceId ?? null, JSON.stringify(spec.command),
      spec.env === null ? null : JSON.stringify(spec.env), spec.mode, spec.model, spec.effort ?? null, spec.resumeSessionId, spec.id);
    if (result.changes !== 1) throw new Error('线程不存在');
  }

  currentTurn(threadId: string): number {
    const row = this.db.raw.prepare('SELECT turn_count FROM threads WHERE id = ?').get(threadId) as { turn_count: number } | undefined;
    return row?.turn_count ?? 0;
  }

  /**
   * 最近送出的一条用户消息，不含当作审批反馈发出去的文字。“重试”按它原样再排一次（FR-THR-04）。
   * 以线程历史为准。分叉后不能把原支线末尾的输入当作当前会话的重试消息。
   */
  lastUserMessage(threadId: string): { hasContext: boolean; text: string; followUp: 'send' | 'queue' | 'steer' } | null {
    const row = this.db.raw
      .prepare(
        `SELECT payload FROM events
          WHERE stream_id = ? AND (json_extract(payload, '$.type') = 'checkpoint.reverted'
            OR (json_extract(payload, '$.type') = 'user.message' AND json_extract(payload, '$.followUp') <> 'response'))
          ORDER BY seq DESC LIMIT 1`,
      )
      .get(threadId) as { payload: string } | undefined;
    if (row === undefined) return null;
    const payload = JSON.parse(row.payload) as EventPayload;
    if (payload.type !== 'user.message') return null;
    return { hasContext: Boolean(payload.approvedPlan || payload.usesGoal || payload.workMode === 'plan' || payload.transferred || payload.attachments?.length || payload.mentions?.length),
      text: payload.text, followUp: payload.followUp === 'steer' || payload.followUp === 'queue' ? payload.followUp : 'send' };
  }

  /** 提供方公布了自己的会话标识，存下来，重启后续接时带回。 */
  setResumeSession(threadId: string, sessionId: string | null): void {
    this.db.raw.prepare('UPDATE threads SET resume_session_id = ? WHERE id = ?').run(sessionId, threadId);
  }

  putReceipt(commandId: string, receipt: CommandReceipt): void {
    this.db.raw
      .prepare('INSERT INTO command_receipts (command_id, receipt) VALUES (?, ?)')
      .run(commandId, JSON.stringify(receipt));
  }

  enqueueEffect(threadId: string, effect: Effect, at: number): void {
    this.db.raw
      .prepare('INSERT INTO outbox_effects (thread_id, effect, created_at) VALUES (?, ?, ?)')
      .run(threadId, JSON.stringify(effect), at);
  }

  updateEffect(id: number, status: EffectStatus, lastError: string | null): void {
    this.db.raw
      .prepare('UPDATE outbox_effects SET status = ?, last_error = ? WHERE id = ?')
      .run(status, lastError, id);
  }

  insertInboxItem(item: InboxItem): void {
    this.db.raw
      .prepare(
        'INSERT INTO inbox_items (id, thread_id, request_id, kind, summary, options, created_at, resolved_at, resolution, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        item.id,
        item.threadId,
        item.requestId,
        item.kind,
        item.summary,
        item.options === null ? null : JSON.stringify(item.options),
        item.createdAt,
        item.resolvedAt,
        item.resolution,
        item.detail === undefined ? null : JSON.stringify(item.detail),
      );
  }

  /** 同一个提供方请求只生成一条待办；重复到达时返回已有的那一条。 */
  findInboxItemByRequest(threadId: string, requestId: string): InboxItem | null {
    const row = this.db.raw
      .prepare(`${INBOX_SELECT} WHERE thread_id = ? AND request_id = ?`)
      .get(threadId, requestId) as InboxRow | undefined;
    return row === undefined ? null : toInboxItem(row);
  }

  openInboxItems(threadId: string): InboxItem[] {
    const rows = this.db.raw
      .prepare(`${INBOX_SELECT} WHERE thread_id = ? AND resolved_at IS NULL ORDER BY created_at, id`)
      .all(threadId) as unknown as InboxRow[];
    return rows.map(toInboxItem);
  }

  resolveInboxItem(id: string, resolution: string, at: number): void {
    this.db.raw
      .prepare('UPDATE inbox_items SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL')
      .run(at, resolution, id);
  }

  /** 收尾一个线程下所有未处理的待办，返回它们的标识。 */
  resolveOpenInboxItems(threadId: string, resolution: string, at: number): string[] {
    const rows = this.openInboxItems(threadId);
    for (const row of rows) this.resolveInboxItem(row.id, resolution, at);
    return rows.map((row) => row.id);
  }
}
