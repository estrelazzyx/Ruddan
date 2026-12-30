import type { EventPayload } from '@marina/contracts';
import type { Core, Sink } from './orchestrator/core.ts';
import type { Effect, EffectRow, Store } from './store.ts';

// 只对本条发送开启的回合收尾。插话没有 startedSeq，迟到的失败也不能结束下一轮。
// 若已收到正文、调用或请求，以实际运行证据为准，不把它当作从未交付的回合。
export function waitingForWrite(store: Store, row: EffectRow): boolean {
  const { effect, threadId } = row;
  if (effect.type !== 'send' || !effect.startedSeq) return false;
  const thread = store.getThread(threadId);
  if (!thread || thread.isArchived || thread.status !== 'running' ||
      (thread.statusReason !== 'turn:submitted' && thread.statusReason !== 'session-started')) return false;
  return !store.db.raw.prepare(`SELECT 1 FROM events WHERE stream_id=? AND seq>? AND
    json_extract(payload, '$.type') IN ('turn.started','turn.end','session.exited','permission.request',
    'question','text.delta','tool.call','tool.result','usage','background.started') LIMIT 1`)
    .get(threadId, effect.startedSeq);
}


export const isLetter = (id: string) => id.startsWith('rd-mail-');

/** 只撤回还在等候的新消息，不更改已交给提供方的回执。 */
export function cancelPending(core: Core, threadId: string, sink: Sink, detail: string, onlyLetters = false) {
  for (const message of core.modules.threads.queue.pending(threadId)) {
    if (onlyLetters && !isLetter(message.messageKey)) continue;
    core.modules.threads.queue.cancel(threadId, message.messageKey, sink.at);
    sink.add(threadId, { type: 'message.delivery', messageId: message.messageKey, state: 'failed', detail });
  }
}

export function leaveLettersInMailbox(core: Core, threadId: string, sink: Sink) {
  cancelPending(core, threadId, sink, '上一轮未完成，未送出的协作消息只保留在邮箱', true);
}

type Receipt = Pick<Extract<EventPayload,{type:'message.delivery'}>, 'state' | 'detail'>;

/** 一次写入可以包含多封协作信件，历史与邮箱都按原始标识逐一取得回执。 */
export function deliveryEvents(effect: Effect, receipt: Receipt): EventPayload[] {
  if (effect.type !== 'send' || !effect.messageId) return [];
  return [effect.messageId, ...(effect.otherLetterIds ?? [])].map(messageId => ({
    type: 'message.delivery', messageId, state: receipt.state, detail: receipt.detail,
  }));
}
