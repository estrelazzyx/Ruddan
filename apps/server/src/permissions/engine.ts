/**
 * 权限请求的裁决（FR-PRM-01、03、04、05；FR-SEC-15）。
 * 提供方发来一条权限请求，这里决定：交给人的审批卡，还是按模式自动放行。
 * 自动放行只有一种：autoAcceptEdits 模式下的文件修改。其余一律问人，不猜、不自动应答。
 * TODO(contracts): ProviderEvent 的 permission.request 目前只有 requestId、summary、options；
 * 这里多出来的 kind、detail、agentName、optionOutcomes 是给适配器补充信息用的，给不出就不填。
 */
import type { PermissionMode } from '@marina/contracts';
import type { Db } from '../db.ts';
import { appendAudit, listAudit, type AuditAction, type AuditEntry } from './audit.ts';
import { writeIn } from '../workspace/db-util.ts';

export type PermissionRequestKind = 'command' | 'fileEdit' | 'other';

export interface ProviderOption {
  id: string;
  label: string;
}

export interface IncomingRequest {
  threadId: string;
  requestId: string;
  /** 这条请求想做什么。不知道就不填：一律问人。 */
  kind?: PermissionRequestKind;
  summary: string;
  /** 提供方给出的选项，原样透传，不改写（FR-PRM-03）。 */
  options: ProviderOption[];
  /** 发起请求的子智能体的名字；顶层智能体为 null（FR-PRM-04）。 */
  agentName?: string | null;
  /** 审批卡上要显示的确切内容：要执行的命令、要写入的文件（FR-INB-03）。 */
  detail?: { command?: unknown; paths?: unknown } | null;
  /** 每个选项代表放行还是拒绝。提供方给得出就带上，给不出就不填，不猜。 */
  optionOutcomes?: Record<string, 'allow' | 'deny'> | null;
}

/** 给人看的审批卡。 */
export interface ApprovalCard {
  threadId: string;
  requestId: string;
  kind: PermissionRequestKind;
  summary: string;
  agentName: string | null;
  /** 要执行的命令；提供方没给就是 null。 */
  command: string[] | null;
  /** 要写入的文件；提供方没给就是 null。 */
  paths: string[] | null;
  /** 提供方给出的选项，原样。 */
  options: ProviderOption[];
  /** 任何审批都可以拒绝（FR-PRM-03）。 */
  canReject: true;
  /** 直接输入文字等价于“拒绝并给出反馈”（FR-PRM-05）。 */
  canReplyWithText: true;
  /** 提出请求时线程所处的模式。之后的放宽不追认这一条（FR-PRM-08）。 */
  modeAtRequest: PermissionMode;
}

export type Decision =
  | { type: 'ask-human'; card: ApprovalCard }
  | { type: 'auto-allow'; reason: string; /** 替人答复时该用的提供方选项。 */ answer: { optionId: string } }
  /** 这条请求之前已经到过：已经答复过，或者已经作废。调用方不要再生成一次待办。 */
  | { type: 'closed'; status: 'answered' | 'cancelled'; outcome: Outcome | null }
  | { type: 'ignored'; reason: string };

export type Outcome = 'approved' | 'denied' | 'option';

export type Answer = { optionId: string } | { text: string };

export type RespondResult =
  | { ok: true; outcome: Outcome; answer: Answer; modeAtRequest: PermissionMode }
  | { ok: false; code: 'not-found' | 'already-answered' | 'unknown-option'; message: string };

interface RequestRow {
  thread_id: string;
  request_id: string;
  kind: string;
  summary: string;
  options: string;
  option_outcomes: string | null;
  agent_name: string | null;
  detail: string | null;
  mode_at_request: string;
  decision: string;
  status: string;
  outcome: string | null;
  answer: string | null;
  actor: string | null;
  created_at: number;
  answered_at: number | null;
}

const SELECT = 'SELECT * FROM permission_requests';
const LIMITS = {
  id: 256,
  summary: 4096,
  options: 32,
  optionId: 256,
  label: 1024,
  agent: 256,
  args: 32,
  arg: 4096,
  paths: 128,
  path: 4096,
} as const;

const clean = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') ? value : null;

const stringList = (value: unknown, maxItems: number, maxLength: number, argv = false): string[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    // 参数可以是空串，丢掉它会改变审批卡上命令的含义。程序名与路径仍不得为空。
    const text = argv && out.length > 0 && item === '' ? '' : clean(item, maxLength);
    if (text === null) return null;
    out.push(text);
  }
  return out;
};

const parseOptions = (text: string): ProviderOption[] => JSON.parse(text) as ProviderOption[];
const parseDetail = (text: string | null): { command: string[] | null; paths: string[] | null } =>
  text === null ? { command: null, paths: null } : (JSON.parse(text) as { command: string[] | null; paths: string[] | null });

function cardOf(row: RequestRow): ApprovalCard {
  const detail = parseDetail(row.detail);
  return {
    threadId: row.thread_id,
    requestId: row.request_id,
    kind: row.kind === 'command' || row.kind === 'fileEdit' ? row.kind : 'other',
    summary: row.summary,
    agentName: row.agent_name,
    command: detail.command,
    paths: detail.paths,
    options: parseOptions(row.options),
    canReject: true,
    canReplyWithText: true,
    modeAtRequest: row.mode_at_request as PermissionMode,
  };
}

function decisionOf(row: RequestRow): Decision {
  if (row.status === 'open') return { type: 'ask-human', card: cardOf(row) };
  return {
    type: 'closed',
    status: row.status === 'cancelled' ? 'cancelled' : 'answered',
    outcome: row.outcome === 'approved' || row.outcome === 'denied' || row.outcome === 'option' ? row.outcome : null,
  };
}

export class PermissionEngine {
  private readonly db: Db;
  private readonly now: () => number;

  constructor(db: Db, deps: { now?: () => number } = {}) {
    this.db = db;
    this.now = deps.now ?? Date.now;
  }

  /** 提供方发来一条权限请求。同一条请求重复到达只记一次，并返回先前的裁决。 */
  onRequest(request: IncomingRequest, context: { mode: PermissionMode }): Decision {
    const threadId = clean(request.threadId, LIMITS.id);
    const requestId = clean(request.requestId, LIMITS.id);
    const summary = clean(request.summary, LIMITS.summary);
    if (threadId === null || requestId === null || summary === null) {
      return { type: 'ignored', reason: '线程标识、请求标识或摘要不合法' };
    }
    if (!Array.isArray(request.options) || request.options.length > LIMITS.options) {
      return { type: 'ignored', reason: '选项太多或不是数组' };
    }
    const options: ProviderOption[] = [];
    for (const option of request.options) {
      const id = clean(option?.id, LIMITS.optionId);
      const text = clean(option?.label, LIMITS.label);
      if (id === null || text === null) return { type: 'ignored', reason: '选项不合法' };
      // 逐字段重新构造，后面只用这份干净的对象。
      options.push({ id, label: text });
    }
    const detail = request.detail ?? null;
    const command = detail === null ? null : stringList(detail.command, LIMITS.args, LIMITS.arg, true);
    const paths = detail === null ? null : stringList(detail.paths, LIMITS.paths, LIMITS.path);
    const agentName = clean(request.agentName, LIMITS.agent);
    const optionOutcomes: Record<string, 'allow' | 'deny'> = {};
    for (const [id, outcome] of Object.entries(request.optionOutcomes ?? {})) {
      if ((outcome === 'allow' || outcome === 'deny') && options.some((option) => option.id === id)) optionOutcomes[id] = outcome;
    }
    const kind: PermissionRequestKind = request.kind === 'command' || request.kind === 'fileEdit' ? request.kind : 'other';

    return writeIn(this.db, () => {
      const existing = this.row(threadId, requestId);
      if (existing !== null) return decisionOf(existing);
      const at = this.now();
      // 唯一的自动放行：autoAcceptEdits 模式下的文件修改，并且提供方说明了哪个选项是“放行”——
      // 不知道该答哪个选项，就没法替人答复，只能照样问人。
      // auto 与 fullAccess 由提供方自己把关；它们仍然来问的，照样问人，Ruddan 不替人应答。
      const allowOption = options.find((option) => optionOutcomes[option.id] === 'allow');
      const autoAllow = context.mode === 'autoAcceptEdits' && kind === 'fileEdit' && allowOption !== undefined;
      const autoAnswer: Answer | null = autoAllow && allowOption !== undefined ? { optionId: allowOption.id } : null;
      this.db.raw
        .prepare(
          `INSERT INTO permission_requests
             (thread_id, request_id, kind, summary, options, option_outcomes, agent_name, detail, mode_at_request, decision, status, outcome, answer, actor, created_at, answered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          threadId,
          requestId,
          kind,
          summary,
          JSON.stringify(options),
          Object.keys(optionOutcomes).length === 0 ? null : JSON.stringify(optionOutcomes),
          agentName,
          command === null && paths === null ? null : JSON.stringify({ command, paths }),
          context.mode,
          autoAllow ? 'auto-allow' : 'ask-human',
          autoAllow ? 'answered' : 'open',
          autoAllow ? 'approved' : null,
          autoAnswer === null ? null : JSON.stringify(autoAnswer),
          autoAllow ? 'policy:autoAcceptEdits' : null,
          at,
          autoAllow ? at : null,
        );
      appendAudit(this.db, {
        threadId,
        requestId,
        action: 'requested',
        actorKind: 'system',
        actor: null,
        mode: context.mode,
        agentName,
        detail: `请求 ${kind === 'other' ? '未说明类型的操作' : kind === 'command' ? '执行命令' : '修改文件'}`,
        at,
      });
      if (autoAllow) {
        appendAudit(this.db, {
          threadId,
          requestId,
          action: 'auto-allowed',
          actorKind: 'policy',
          actor: 'autoAcceptEdits 模式下自动接受文件修改',
          mode: context.mode,
          agentName,
          detail: summary,
          at,
        });
        // 只有第一次到达才返回“自动放行”（带上该用的选项）；之后再到达按“已处理”返回，免得答复被送两遍。
        if (autoAnswer !== null) {
          return { type: 'auto-allow', reason: 'autoAcceptEdits 模式下自动接受文件修改', answer: autoAnswer };
        }
        return { type: 'ignored', reason: '请求没有写进去' };
      }
      const created = this.row(threadId, requestId);
      return created === null ? { type: 'ignored', reason: '请求没有写进去' } : decisionOf(created);
    });
  }

  /**
   * 答复一条挂着的请求。答复原样交还给提出请求的智能体，同一条请求只生效一次。
   * 选项 ID 必须是提供方给过的；直接输入文字等价于“拒绝并给出反馈”（FR-PRM-05）。
   */
  respond(input: { threadId: string; requestId: string; answer: Answer; actor: string | null }): RespondResult {
    return writeIn(this.db, () => {
      const row = this.row(input.threadId, input.requestId);
      if (row === null) return { ok: false, code: 'not-found', message: '没有这条审批请求' };
      if (row.status !== 'open') {
        const message =
          row.decision === 'auto-allow' ? '这条请求已经按当前模式自动放行' : '这条审批已经处理过，重复的答复不生效';
        return { ok: false, code: 'already-answered', message };
      }
      const options = parseOptions(row.options);
      const outcomes = row.option_outcomes === null ? {} : (JSON.parse(row.option_outcomes) as Record<string, 'allow' | 'deny'>);
      let outcome: Outcome;
      let action: AuditAction;
      let optionId: string | null = null;
      let answer: Answer;
      const given: Answer = input.answer;
      if ('optionId' in given) {
        const wanted = given.optionId;
        const matches = options.filter((option) => option.id === wanted);
        if (matches.length !== 1) {
          return { ok: false, code: 'unknown-option', message: '这不是提供方给出的选项，没有答复' };
        }
        optionId = matches[0]?.id ?? null;
        const known = optionId === null ? undefined : outcomes[optionId];
        outcome = known === 'allow' ? 'approved' : known === 'deny' ? 'denied' : 'option';
        action = known === 'allow' ? 'approved' : known === 'deny' ? 'denied' : 'answered-option';
        answer = { optionId: wanted };
      } else {
        // 直接输入文字：拒绝，并把这段话原样交给智能体（FR-PRM-05）。
        outcome = 'denied';
        action = 'denied';
        answer = { text: given.text };
      }
      const at = this.now();
      this.db.raw
        .prepare('UPDATE permission_requests SET status = ?, outcome = ?, answer = ?, actor = ?, answered_at = ? WHERE thread_id = ? AND request_id = ?')
        .run('answered', outcome, JSON.stringify(answer), input.actor, at, input.threadId, input.requestId);
      appendAudit(this.db, {
        threadId: input.threadId,
        requestId: input.requestId,
        action,
        actorKind: 'user',
        actor: input.actor,
        optionId,
        mode: row.mode_at_request as PermissionMode,
        agentName: row.agent_name,
        detail: 'text' in answer ? answer.text : null,
        at,
      });
      return { ok: true, outcome, answer, modeAtRequest: row.mode_at_request as PermissionMode };
    });
  }

  /** 等着人答复的审批卡。 */
  openCards(threadId: string): ApprovalCard[] {
    const rows = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? AND status = ? ORDER BY created_at, rowid`).all(threadId, 'open') as unknown as RequestRow[];
    return rows.filter((row) => row.decision === 'ask-human').map(cardOf);
  }

  /** 某条请求的审批卡内容：要执行的命令、要写入的文件、发起的子智能体。没有这条请求时为 null。 */
  details(threadId: string, requestId: string): { command: string[] | null; paths: string[] | null; agentName: string | null } | null {
    const row = this.row(threadId, requestId);
    if (row === null) return null;
    const card = cardOf(row);
    return { command: card.command, paths: card.paths, agentName: card.agentName };
  }

  /**
   * 提供方自己了结了一条请求（例如这一轮被中断时它把挂着的审批撤了）：把这一条如实记成作废。
   * 返回它之前是否还挂着。只动这一条，同一线程上别的请求不受影响。
   */
  cancel(threadId: string, requestId: string, reason: string): boolean {
    return writeIn(this.db, () => {
      const row = this.row(threadId, requestId);
      if (row === null || row.status !== 'open') return false;
      this.db.raw
        .prepare('UPDATE permission_requests SET status = ? WHERE thread_id = ? AND request_id = ?')
        .run('cancelled', threadId, requestId);
      appendAudit(this.db, {
        threadId,
        requestId,
        action: 'cancelled',
        actorKind: 'system',
        actor: reason,
        mode: row.mode_at_request as PermissionMode,
        agentName: row.agent_name,
        detail: row.summary,
        at: this.now(),
      });
      return true;
    });
  }

  /** 会话结束、线程归档、服务重启：把还没答的请求如实记成作废，返回条数。 */
  cancelOpen(threadId: string, reason: string): number {
    return writeIn(this.db, () => {
      const at = this.now();
      const rows = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? AND status = ?`).all(threadId, 'open') as unknown as RequestRow[];
      for (const row of rows) {
        this.db.raw.prepare('UPDATE permission_requests SET status = ? WHERE thread_id = ? AND request_id = ?').run('cancelled', threadId, row.request_id);
        appendAudit(this.db, {
          threadId,
          requestId: row.request_id,
          action: 'cancelled',
          actorKind: 'system',
          actor: reason,
          mode: row.mode_at_request as PermissionMode,
          agentName: row.agent_name,
          detail: row.summary,
          at,
        });
      }
      return rows.length;
    });
  }

  /** 线程内的审批留痕（FR-SEC-15）。 */
  audit(threadId: string): AuditEntry[] {
    return listAudit(this.db, threadId);
  }

  private row(threadId: string, requestId: string): RequestRow | null {
    const row = this.db.raw.prepare(`${SELECT} WHERE thread_id = ? AND request_id = ?`).get(threadId, requestId) as RequestRow | undefined;
    return row === undefined ? null : row;
  }
}
