import type { ThreadSummary } from '@marina/contracts';
import type { Db } from '../db.ts';
import { endReviewTurn } from '../workspace/checkpoints.ts';
import { checkoutKey } from '../workspace/checkout.ts';
import type { Core, Sink } from './core.ts';
import { leaveLettersInMailbox } from '../delivery.ts';
import { endPlan } from './work-mode.ts';
import { backgroundReason, restartWhenFree } from './background.ts';

const reasons = { completed: 'completed', interrupted: 'stopped', error: 'error' } as const;
type EndReason = keyof typeof reasons;
interface Pending { turnId: string; reason: EndReason; since: number }

export function pendingCheckpoint(db: Db, id: string): Pending | undefined {
  return db.raw.prepare('SELECT turn_id AS turnId, reason, since FROM pending_checkpoints WHERE thread_id = ?')
    .get(id) as Pending | undefined;
}

/** 同一回合只接受一次结束。补存后 pending 已清除，不能再用它判断重复事件。 */
export function alreadyFinished(db: Db, id: string): boolean {
  const last = db.raw.prepare(
    "SELECT json_extract(payload, '$.type') AS type FROM events WHERE stream_id = ? " +
    "AND json_extract(payload, '$.type') IN ('turn.started','turn.end') ORDER BY seq DESC LIMIT 1"
  ).get(id);
  return last?.type === 'turn.end';
}

/** 在提供方和用户补存共用的事务内完成。失败时不发 turn.end，避免触发验证、就绪通知和下一轮。 */
export function saveTurnCheckpoint(
  core: Core, thread: ThreadSummary, sink: Sink, turnId: string, reason: EndReason, retry = false,
): string | null {
  const id = thread.id;
  const { db } = core.store;
  const { workspace, threads } = core.modules;
  threads.queue.hold(id, 'checkpoint', '回合结束后的检查点', sink.at);
  const record = thread.workspace === 'worktree' ? workspace.getWorktree(id) : null;
  const wrongTree = thread.workspace === 'worktree' && (!record || record.path !== thread.cwd ||
    record.projectRoot !== thread.projectId || (!!record.checkoutKey && record.checkoutKey !== checkoutKey(thread.cwd)));
  const label = '第 ' + turnId + (retry ? ' 轮补存' : ' 轮结束');
  const result = wrongTree
    ? { ok: false as const, code: 'git-failed' as const, message: '工作树目录已改变，请先恢复原目录' }
    : workspace.captureCheckpoint(id, thread.cwd, { label, allowEmpty: retry });
  // 普通非 Git 目录没有快照。已知是 Git 的线程丢失目录、权限或 Git 工具时不能视为保存成功。
  if (!result.ok && (retry || result.code !== 'not-a-worktree' || thread.workspace === 'worktree' ||
      db.raw.prepare('SELECT 1 FROM review_turn WHERE thread_id = ? AND turn = ?').get(id, Number(turnId)))) {
    const message = '本轮检查点未保存，排队消息已暂停。请检查工作树后重试保存。' + result.message;
    if (!retry) {
      db.raw.prepare('INSERT INTO pending_checkpoints (thread_id, turn_id, reason, since) VALUES (?, ?, ?, ?)')
        .run(id, turnId, reason, sink.at);
      sink.add(id, { type: 'error', message });
      sink.setState(id, 'failed', 'checkpoint-failed');
    }
    return message;
  }
  endReviewTurn(db, id, Number(turnId), result);
  if (result.ok && !result.skipped) {
    sink.add(id, { type: 'checkpoint.saved', checkpointId: String(result.checkpoint.seq), turnId });
  }
  if (retry) db.raw.prepare('DELETE FROM pending_checkpoints WHERE thread_id = ? AND turn_id = ?').run(id, turnId);
  if (reason !== 'completed') leaveLettersInMailbox(core, id, sink);
  threads.queue.release(id, 'checkpoint');
  const plan=endPlan(db,id,reason==='completed',!!core.capabilities(thread.driverId)?.reportsPlanBody);
  sink.add(id, { type: 'turn.end', turnId, reason: reasons[reason], ...(plan ? {plan:true as const}:{}) });
  sink.setState(id, reason === 'error' ? 'failed' : 'idle', reason === 'completed' ? backgroundReason(db, id) : 'turn:' + reason);
  restartWhenFree(core, id, sink);
  return null;
}
