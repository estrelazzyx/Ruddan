/**
 * 审批留痕（FR-SEC-15）：只追加的本地记录。
 * 谁在何时批准或拒绝了哪个请求、当时是哪一档模式、是哪个智能体提出的，线程内可查。
 */
import type { PermissionMode } from '@marina/contracts';
import type { Db } from '../db.ts';
import { writeIn } from '../workspace/db-util.ts';

export type AuditAction =
  | 'requested'
  | 'auto-allowed'
  | 'approved'
  | 'denied'
  | 'answered-option'
  | 'cancelled'
  | 'mode-set'
  | 'mode-changed'
  | 'push-confirmed'
  | 'push-rejected'
  | 'merge-confirmed'
  | 'merge-rejected'
  | 'auto-merge-started'
  | 'auto-merge-stopped'
  | 'pr-edit-rejected'
  | 'pr-edit-confirmed'
  | 'pr-edit-completed'
  | 'pr-edit-uncertain'
  | 'merge-completed';

export type ActorKind = 'user' | 'policy' | 'system';

export interface AuditEntry {
  id: number;
  threadId: string;
  requestId: string | null;
  action: AuditAction;
  actorKind: ActorKind;
  /** 用户：设备或会话的标识；策略：写明是哪条策略；系统：原因。 */
  actor: string | null;
  optionId: string | null;
  mode: PermissionMode;
  agentName: string | null;
  detail: string | null;
  at: number;
}

interface AuditRow {
  id: number;
  thread_id: string;
  request_id: string | null;
  audit_action: string;
  actor_kind: string;
  actor: string | null;
  option_id: string | null;
  mode: string;
  agent_name: string | null;
  detail: string | null;
  at: number;
}

const ACTIONS: readonly AuditAction[] = [
  'requested',
  'auto-allowed',
  'approved',
  'denied',
  'answered-option',
  'cancelled',
  'mode-set',
  'mode-changed',
  'push-confirmed',
  'push-rejected',
  'merge-confirmed',
  'merge-rejected',
  'auto-merge-started',
  'auto-merge-stopped',
  'pr-edit-rejected',
  'pr-edit-confirmed',
  'pr-edit-completed',
  'pr-edit-uncertain',
  'merge-completed',
];

const isAction = (value: string): value is AuditAction => (ACTIONS as readonly string[]).includes(value);
const isMode = (value: string): value is PermissionMode =>
  value === 'supervised' || value === 'autoAcceptEdits' || value === 'auto' || value === 'fullAccess';

function toEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    threadId: row.thread_id,
    requestId: row.request_id,
    action: isAction(row.audit_action) ? row.audit_action : 'cancelled',
    actorKind: row.actor_kind === 'user' || row.actor_kind === 'policy' ? row.actor_kind : 'system',
    actor: row.actor,
    optionId: row.option_id,
    mode: isMode(row.mode) ? row.mode : 'supervised',
    agentName: row.agent_name,
    detail: row.detail,
    at: row.at,
  };
}

/** 追加一条留痕。只能追加，没有更新和删除。 */
export function appendAudit(
  db: Db,
  entry: {
    threadId: string;
    requestId?: string | null;
    action: AuditAction;
    actorKind: ActorKind;
    actor?: string | null;
    optionId?: string | null;
    mode: PermissionMode;
    agentName?: string | null;
    detail?: string | null;
    at: number;
  },
): number {
  return writeIn(db, () => {
    const result = db.raw
      .prepare(
        `INSERT INTO approval_audit (thread_id, request_id, audit_action, actor_kind, actor, option_id, mode, agent_name, detail, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.threadId,
        entry.requestId ?? null,
        entry.action,
        entry.actorKind,
        entry.actor ?? null,
        entry.optionId ?? null,
        entry.mode,
        entry.agentName ?? null,
        entry.detail ?? null,
        entry.at,
      );
    return Number(result.lastInsertRowid);
  });
}

/** 某个线程的留痕，按先后排列。 */
export function listAudit(db: Db, threadId: string): AuditEntry[] {
  const rows = db.raw
    .prepare('SELECT * FROM approval_audit WHERE thread_id = ? ORDER BY id')
    .all(threadId) as unknown as AuditRow[];
  return rows.map(toEntry);
}
