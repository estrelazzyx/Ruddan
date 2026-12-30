/**
 * 运行模式（FR-PRM-01、02、06、08）。
 * 四档模式只展示提供方真正支持的；新线程默认“监督”；改默认值要二次确认；
 * 运行中切换：从宽到严立刻生效，从严到宽只影响之后的请求。
 */
import { randomUUID } from 'node:crypto';
import type { PermissionMode, ProviderCapabilities } from '@marina/contracts';
import type { Db } from '../db.ts';
import { appendAudit } from './audit.ts';
import { writeIn } from '../workspace/db-util.ts';
import { canonicalProjectRoot } from '../workspace/project-root.ts';

/** 从严到宽。只用来比较宽严，不代表任何提供方的参数。 */
export const MODE_ORDER: readonly PermissionMode[] = ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'];
/** 新线程的默认模式（FR-PRM-02）。 */
export const DEFAULT_MODE: PermissionMode = 'supervised';
/** 二次确认的有效期。 */
export const CONFIRMATION_TTL_MS = 5 * 60_000;

export type Capabilities = Pick<ProviderCapabilities, 'permissionModes'>;

export function isMode(value: unknown): value is PermissionMode {
  return (MODE_ORDER as readonly unknown[]).includes(value);
}

const width = (mode: PermissionMode): number => MODE_ORDER.indexOf(mode);

/** a 比 b 宽。 */
export function isWiderThan(a: PermissionMode, b: PermissionMode): boolean {
  return width(a) > width(b);
}

/** 提供方声明的、我们认识的那几档，按从严到宽。 */
export function supportedModes(capabilities: Capabilities): PermissionMode[] {
  const declared = new Set(capabilities.permissionModes.filter(isMode));
  return MODE_ORDER.filter((mode) => declared.has(mode));
}

/** 界面上可以展示的模式（FR-PRM-01）。提供方一档都不提供时回落到“监督”（FR-PRM-06）。 */
export function modesFor(capabilities: Capabilities): PermissionMode[] {
  const modes = supportedModes(capabilities);
  return modes.length === 0 ? [DEFAULT_MODE] : modes;
}

export interface ModeContext {
  /** 建线程时明确选的。 */
  requested?: PermissionMode | null;
  /** 人确认过的项目级默认值。 */
  projectDefault?: PermissionMode | null;
  /** 人改过的环境级默认值。 */
  userDefault?: PermissionMode | null;
  capabilities: Capabilities;
}

export type ModeResolution =
  | { ok: true; mode: PermissionMode; source: 'thread' | 'project' | 'user' | 'builtin' }
  | { ok: false; code: 'mode-not-supported' | 'default-not-supported'; message: string; supported: PermissionMode[] };

/**
 * 定下线程该用哪一档模式。线程自己选的 > 项目级默认 > 用户默认 > “监督”。
 * 提供方不支持的模式绝不顶替：明确选了不支持的，如实拒绝，不悄悄换一档。
 */
export function resolveMode(context: ModeContext): ModeResolution {
  const supported = supportedModes(context.capabilities);
  const supportedSet = new Set(supported);
  const fail = (code: 'mode-not-supported' | 'default-not-supported', message: string): ModeResolution => ({
    ok: false,
    code,
    message,
    supported: modesFor(context.capabilities),
  });
  if (context.requested != null) {
    if (supportedSet.size === 0 || !supportedSet.has(context.requested)) {
      return fail('mode-not-supported', `这个提供方不支持“${label(context.requested)}”模式`);
    }
    return { ok: true, mode: context.requested, source: 'thread' };
  }
  if (supportedSet.size === 0) return { ok: true, mode: DEFAULT_MODE, source: 'builtin' };
  for (const candidate of [
    { mode: context.projectDefault, source: 'project' as const },
    { mode: context.userDefault, source: 'user' as const },
    { mode: DEFAULT_MODE, source: 'builtin' as const },
  ]) {
    if (candidate.mode != null && supportedSet.has(candidate.mode)) return { ok: true, mode: candidate.mode, source: candidate.source };
  }
  return fail('default-not-supported', `这个提供方不支持“监督”，需要人明确选一档：${supported.map(label).join('、')}`);
}

/** 模式的中文名，用在提示里。 */
export function label(mode: PermissionMode): string {
  switch (mode) {
    case 'supervised':
      return '监督';
    case 'autoAcceptEdits':
      return '自动接受编辑';
    case 'auto':
      return '自动';
    case 'fullAccess':
      return '完全访问';
  }
}

// ---------- 默认值与二次确认（FR-PRM-02） ----------

export interface PendingDefaultChange {
  nonce: string;
  scope: 'env' | 'project';
  projectRoot: string | null;
  from: PermissionMode | null;
  to: PermissionMode;
  requestedAt: number;
  expiresAt: number;
}

interface DefaultChangeRow {
  nonce: string;
  scope: string;
  project_root: string | null;
  from_mode: string | null;
  to_mode: string;
  requested_at: number;
  expires_at: number;
}

function toPending(row: DefaultChangeRow): PendingDefaultChange {
  return {
    nonce: row.nonce,
    scope: row.scope === 'project' ? 'project' : 'env',
    projectRoot: row.project_root,
    from: isMode(row.from_mode) ? row.from_mode : null,
    to: row.to_mode as PermissionMode,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
  };
}

/** 用户改过的环境级默认模式；没改过就是 null（即“监督”）。 */
export function userDefault(db: Db): PermissionMode | null {
  const row = db.raw.prepare('SELECT mode FROM permission_defaults WHERE id = 1').get() as { mode: string } | undefined;
  return row !== undefined && isMode(row.mode) ? row.mode : null;
}

/** 人确认过的项目级默认模式。按项目的规范路径查，同一个目录的另一种写法查到的也是这一份。 */
export function projectDefault(db: Db, projectRoot: string): PermissionMode | null {
  const row = db.raw
    .prepare('SELECT mode FROM project_mode_overrides WHERE project_root = ?')
    .get(canonicalProjectRoot(projectRoot)) as { mode: string } | undefined;
  return row !== undefined && isMode(row.mode) ? row.mode : null;
}

/** 发起一次默认模式的修改，返回待确认的凭据。第二步必须复述同一档模式才算确认。 */
export function requestDefaultChange(
  db: Db,
  input: { scope: 'env' | 'project'; projectRoot?: string | null; to: PermissionMode; at: number },
): PendingDefaultChange {
  if (!isMode(input.to)) throw new RangeError('未知的运行模式');
  if (input.scope === 'project' && (input.projectRoot == null || input.projectRoot === '')) {
    throw new RangeError('项目级默认值必须指明是哪个项目');
  }
  const from = input.scope === 'project' ? projectDefault(db, input.projectRoot ?? '') : userDefault(db);
  const change: PendingDefaultChange = {
    nonce: randomUUID(),
    scope: input.scope,
    // 存规范路径：确认之后写进项目覆盖表的就是它，之后按任何一种写法来查都对得上。
    projectRoot: input.scope === 'project' ? canonicalProjectRoot(input.projectRoot ?? '') : null,
    from,
    to: input.to,
    requestedAt: input.at,
    expiresAt: input.at + CONFIRMATION_TTL_MS,
  };
  writeIn(db, () => {
    db.raw
      .prepare(
        'INSERT INTO permission_default_changes (nonce, scope, project_root, from_mode, to_mode, requested_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(change.nonce, change.scope, change.projectRoot, change.from, change.to, change.requestedAt, change.expiresAt);
  });
  return change;
}

export function pendingDefaultChange(db: Db, nonce: string): PendingDefaultChange | null {
  const row = db.raw.prepare('SELECT * FROM permission_default_changes WHERE nonce = ?').get(nonce) as
    | DefaultChangeRow
    | undefined;
  return row === undefined ? null : toPending(row);
}

export type ConfirmResult =
  | { ok: true; applied: PendingDefaultChange }
  | { ok: false; code: 'not-found' | 'expired' | 'mismatch'; message: string };

/** 第二步：复述要改成的那一档。凭据只能用一次，过期作废。 */
export function confirmDefaultChange(
  db: Db,
  nonce: string,
  input: { to: PermissionMode; at: number },
): ConfirmResult {
  return writeIn(db, () => {
    const pending = pendingDefaultChange(db, nonce);
    if (pending === null) return { ok: false, code: 'not-found', message: '没有这一等待确认的修改（可能已经确认过）' };
    if (input.at >= pending.expiresAt) {
      db.raw.prepare('DELETE FROM permission_default_changes WHERE nonce = ?').run(nonce);
      return { ok: false, code: 'expired', message: '这次确认已经过期，请重新发起' };
    }
    if (input.to !== pending.to) {
      return { ok: false, code: 'mismatch', message: `第二步要复述同一档模式（待确认的是“${label(pending.to)}”）` };
    }
    if (pending.scope === 'project') {
      db.raw
        .prepare(
          `INSERT INTO project_mode_overrides (project_root, mode, confirmed_at) VALUES (?, ?, ?)
           ON CONFLICT(project_root) DO UPDATE SET mode = excluded.mode, confirmed_at = excluded.confirmed_at`,
        )
        .run(pending.projectRoot, pending.to, input.at);
    } else {
      db.raw
        .prepare(
          `INSERT INTO permission_defaults (id, mode, updated_at) VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
        )
        .run(pending.to, input.at);
    }
    db.raw.prepare('DELETE FROM permission_default_changes WHERE nonce = ?').run(nonce);
    return { ok: true, applied: pending };
  });
}

// ---------- 线程的模式（FR-PRM-08） ----------

export interface ThreadMode {
  mode: PermissionMode;
  changedAt: number;
  /** 每切换一次加一。请求记下提出时的序号，之后的放宽不追认它。 */
  changeSeq: number;
}

export function threadMode(db: Db, threadId: string): ThreadMode | null {
  const row = db.raw.prepare('SELECT mode, changed_at, change_seq FROM thread_modes WHERE thread_id = ?').get(threadId) as
    | { mode: string; changed_at: number; change_seq: number }
    | undefined;
  if (row === undefined || !isMode(row.mode)) return null;
  return { mode: row.mode, changedAt: row.changed_at, changeSeq: row.change_seq };
}

export type ModeChangeResult =
  | { ok: true; from: PermissionMode | null; to: PermissionMode; widened: boolean; changeSeq: number }
  | { ok: false; code: 'mode-not-supported'; message: string };

/**
 * 给线程定下模式，或切换运行中线程的模式。提供方不支持的那一档拒绝切换，不顶替。
 * 从宽到严：之后的请求立刻按新模式裁决。从严到宽：已经挂着等人答的请求保持不变，不追认。
 */
export function setThreadMode(
  db: Db,
  input: { threadId: string; to: PermissionMode; capabilities: Capabilities; at: number; actor: string | null },
): ModeChangeResult {
  if (!supportedModes(input.capabilities).includes(input.to)) {
    return { ok: false, code: 'mode-not-supported', message: `这个提供方不支持“${label(input.to)}”模式` };
  }
  return writeIn(db, () => {
    const before = threadMode(db, input.threadId);
    const seq = before === null ? 0 : before.changeSeq + 1;
    db.raw
      .prepare(
        `INSERT INTO thread_modes (thread_id, mode, changed_at, change_seq) VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET mode = excluded.mode, changed_at = excluded.changed_at, change_seq = excluded.change_seq`,
      )
      .run(input.threadId, input.to, input.at, seq);
    appendAudit(db, {
      threadId: input.threadId,
      action: before === null ? 'mode-set' : 'mode-changed',
      actorKind: 'user',
      actor: input.actor,
      mode: input.to,
      detail: before === null ? null : `${label(before.mode)} → ${label(input.to)}`,
      at: input.at,
    });
    return { ok: true, from: before?.mode ?? null, to: input.to, widened: before === null ? false : isWiderThan(input.to, before.mode), changeSeq: seq };
  });
}
