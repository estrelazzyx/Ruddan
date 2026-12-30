import type { ThreadEvent, ThreadSync, Transport, TransportEvent } from '../../../lib/transport.ts';

/** 前一批已按序号排好且无重复。实时追加和向前翻页直接拼接，只有交叠或乱序才需要按序号合并。 */
export function mergeEvents(previous: ThreadEvent[], incoming: ThreadEvent[]): ThreadEvent[] {
  if (!incoming.length) return previous;
  if (incoming.every((event, i) => i === 0 || event.seq > incoming[i - 1]!.seq)) {
    if (!previous.length || previous.at(-1)!.seq < incoming[0]!.seq) return previous.concat(incoming);
    if (incoming.at(-1)!.seq < previous[0]!.seq) return incoming.concat(previous);
  }
  const bySeq = new Map(previous.map(event => [event.seq, event]));
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * 实时输出只合并当前微任务前的事件，不等定时器。补齐时合并连续的多页，
 * 以免每收到一页都重新排版整个会话。断线、失败或追平时，先交付事件再改变状态。
 */
export function subscribeFeed(transport: Pick<Transport, 'subscribe'>, threadId: string,
  receive: (events: ThreadEvent[]) => void, sync: (state: ThreadSync) => void): () => void {
  let pending: ThreadEvent[] = [];
  let syncing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    receive(batch);
  };
  const stop = transport.subscribe((event: TransportEvent) => {
    if (event.type === 'thread.sync' && event.threadId === threadId) {
      flush();
      syncing = event.state === 'syncing';
      sync(event.state);
    }
    if (event.type !== 'thread.event' || event.threadId !== threadId) return;
    const { type: _, ...wire } = event;
    pending.push(wire);
    if (pending.length === 1) {
      // 慢连接也要展示补齐进度，不能一直等到最后一页。
      if (syncing) timer = setTimeout(flush, 250);
      else queueMicrotask(flush);
    }
  });
  return () => {
    stop();
    pending = [];
    if (timer !== undefined) clearTimeout(timer);
  };
}
