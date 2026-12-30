import type { ThreadSpec } from '../store.ts';
import type { Db } from '../db.ts';
import type { Checkpoint } from '../workspace/checkpoints.ts';
import { restoreIdentity } from '../workspace/restore-git.ts';

/** 仅本机持有原生对话与回合标识。历史记录没有可核实的位置时不能猜测。 */
export interface Position {
  driver: string;
  instance_id: string | null;
  session_id: string;
  provider_turn_id: string;
  turn: number;
  checkout: string;
}

export function putPosition(db: Db, id: string, slot: string, value: Position) {
  db.raw.prepare(
    'INSERT OR REPLACE INTO checkpoint_positions(thread_id, slot, turn, driver, instance_id, session_id, provider_turn_id, checkout) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, slot, value.turn, value.driver, value.instance_id, value.session_id, value.provider_turn_id, value.checkout);
}

/** 只在回滚生成的原生会话上启用严格续接，避免影响一般线程的恢复策略。 */
export function requiredResumeTurn(db: Db, spec: ThreadSpec): string | undefined {
  if (!spec.resumeSessionId) return;
  const row = db.raw.prepare(
    "SELECT provider_turn_id FROM checkpoint_positions WHERE thread_id=? AND slot='fork' AND driver=? AND instance_id IS ? AND session_id=?"
  ).get(spec.id, spec.driverId, spec.providerInstanceId ?? null, spec.resumeSessionId);
  return row?.provider_turn_id as string | undefined;
}

export function rememberPosition(db: Db, spec: ThreadSpec | null, turn: number, providerTurnId?: string) {
  if (!spec || !providerTurnId || !spec.resumeSessionId || !Number.isSafeInteger(turn) || turn < 1) return;
  if ([spec.resumeSessionId, providerTurnId].some(key => key.length > 512 || /[\p{C}\p{Z}]/u.test(key))) return;
  const checkout = restoreIdentity(spec.cwd);
  if (!checkout) return;
  const position: Position = {
    driver: spec.driverId, instance_id: spec.providerInstanceId ?? null, session_id: spec.resumeSessionId,
    provider_turn_id: providerTurnId, turn, checkout,
  };
  putPosition(db, spec.id, 'turn:' + turn, position);
  putPosition(db, spec.id, 'current', position);
  // 同一分支的后续启动也核对最近一个经原生协议确认的回合。启动失败不可解除保护。
  db.raw.prepare("UPDATE checkpoint_positions SET provider_turn_id=?,turn=? WHERE thread_id=? AND slot='fork' AND session_id=?")
    .run(providerTurnId, turn, spec.id, spec.resumeSessionId);
}

export function positions(db: Db, spec: ThreadSpec) {
  const rows = db.raw.prepare('SELECT * FROM checkpoint_positions WHERE thread_id = ?').all(spec.id) as unknown as (Position & { slot: string })[];
  const locations = new Map(rows.filter(p => p.driver === spec.driverId && p.instance_id === (spec.providerInstanceId ?? null))
    .map(p => [p.slot, p]));
  const current = locations.get('current');
  const turn = Number(db.raw.prepare('SELECT turn_count FROM threads WHERE id = ?').get(spec.id)?.turn_count);
  return {
    turn,
    current: current?.session_id === spec.resumeSessionId && current?.turn === turn ? current : undefined,
    at: (checkpoint: Checkpoint) => locations.get(checkpoint.turnId ? 'turn:' + checkpoint.turnId : 'backup:' + checkpoint.seq),
  };
}
