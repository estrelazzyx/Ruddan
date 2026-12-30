import type { Notice, Transport } from '../../lib/transport.ts';
import { createLocalNotifier, type NotifierSources } from './engine.ts';

/** 同一个来源只保留一个定时器。新事件可以提前一次重试，连续事件不会推迟已经安排的读取。 */
export function watchNotifications(transport: Pick<Transport, 'connectionState' | 'subscribe'>,
  sources: Omit<NotifierSources, 'onReadError'>) {
  let live = true;
  let pending: { timer: ReturnType<typeof setTimeout>; delay: number } | undefined;
  const cancel = () => {
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
  };
  function schedule(delay: number) {
    if (!live || (pending && pending.delay <= delay)) return;
    cancel();
    const timer = setTimeout(() => {
      pending = undefined;
      if (live && (!transport.connectionState || transport.connectionState === 'online')) void notifier.sync();
    }, delay);
    pending = { timer, delay };
  }
  const notifier = createLocalNotifier({
    ...sources,
    show: notice => { if (live) sources.show(notice); },
    onReadError: () => { if (transport.connectionState === 'online') schedule(5000); },
  });
  const unsubscribe = transport.subscribe(event => {
    if (event.type === 'inbox.changed' || event.type === 'thread.changed') schedule(500);
    if (event.type === 'connection.health') {
      if (event.state === 'online') schedule(500);
      else cancel();
    }
  });
  void notifier.start();
  return () => {
    live = false;
    cancel();
    unsubscribe();
  };
}

/** 首次只取游标。重连按正序补齐，限制在第一页看到的最大序号，避免持续来消息时追不完。 */
export async function readNoticeFeed(transport: Transport, after?: number) {
  const records: Notice[] = [];
  if (after === undefined) {
    const { revision } = await transport.call('notification.list', { limit: 1, newestFirst: true });
    return { records, revision };
  }
  let revision: number | undefined;
  let cursor = after;
  for (;;) {
    const page = await transport.call('notification.list', { after: cursor, limit: 200, alertsOnly: true,
      ...(revision === undefined ? {} : { before: revision + 1 }) });
    revision ??= page.revision;
    for (const row of page.records) {
      if (row.state === 'pending' && row.revision <= revision) records.push(row);
    }
    if (!page.hasMore) return { records, revision };
    const last = page.records.at(-1)?.revision;
    if (!last || last <= cursor) throw new Error('通知分页没有前进');
    cursor = last;
  }
}
