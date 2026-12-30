import type { EventPayload, ThreadStatus } from '@marina/contracts';
import type { Db } from '../db.ts';
import type { Sink } from '../orchestrator/core.ts';

type Restored = NonNullable<Extract<EventPayload, { type: 'thread.state' }>['restoredFromWait']>;

/** 等待只是暂停输入。原来的回合仍可审查，结束等待不会产生新回合或重新运行验证。 */
export function restoreAfterWait(db: Db, sink: Sink, id: string, cause: Restored) {
  const previous = db.raw.prepare(`SELECT json_extract(payload,'$.status') status, json_extract(payload,'$.reason') reason
    FROM events WHERE stream_id=? AND payload LIKE '{"type":"thread.state"%'
    AND json_extract(payload,'$.status') != 'waiting' ORDER BY seq DESC LIMIT 1`).get(id);
  let status: ThreadStatus;
  let reason: string;
  if ((previous?.status === 'ready' || previous?.status === 'readyUnverified') &&
      typeof previous.reason === 'string' && previous.reason.startsWith('verify:')) {
    // 等待期间查看差异也可能让验证证据过期。以当前落库结果为准，不能把旧的通过标记带回来。
    const loaded = db.raw.prepare("SELECT 1 FROM schema_modules WHERE name='verification'").get();
    const result = loaded && db.raw.prepare("SELECT json_extract(result,'$.status') AS status FROM verification_results WHERE thread_id=?")
      .get(id);
    if (!result || 'verify:' + result.status !== previous.reason) {
      status = 'readyUnverified';
      reason = 'verify:expired';
    } else {
      status = previous.status;
      reason = previous.reason;
    }
  } else if (previous?.status === 'idle' && previous.reason === 'turn:completed') {
    status = 'idle';
    reason = 'turn:completed';
  } else {
    sink.setState(id, 'idle', 'wait:' + cause);
    return;
  }
  sink.inTransaction.updateThreadState(id, status, reason, sink.at);
  sink.add(id, { type: 'thread.state', status, reason, restoredFromWait: cause });
}
