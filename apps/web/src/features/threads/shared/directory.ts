import type { ThreadSummary, Transport } from '../../../lib/transport.ts';

type Listing = { threads: ThreadSummary[] };
interface Snapshot {
  data: Listing | null;
  error: Error | null;
  loading: boolean;
  refreshing: boolean;
}
const empty: Snapshot = { data: null, error: null, loading: false, refreshing: false };
const loading = { ...empty, loading: true, refreshing: true };
export const inactiveDirectory = {
  subscribe: () => () => {},
  read: () => empty,
  reload: () => {},
};

export function directoryScope(client: Transport) {
  return JSON.stringify(['environmentId' in client ? client.environmentId : null, client.session?.id,
    client.session?.revokedAt, client.session?.scopes, client.supports('thread.list')]);
}

const directories = new WeakMap<Transport, { scope: string; entries: Map<boolean, ReturnType<typeof createDirectory>> }>();

/** 同一连接的侧栏、对话页、命令与引用共用一次读取。归档列表有独立的查询范围。 */
export function directoryFor(client: Transport, archived = false) {
  const scope = directoryScope(client);
  let cache = directories.get(client);
  if (cache?.scope !== scope) {
    cache = { scope, entries: new Map() };
    directories.set(client, cache);
  }
  const { entries } = cache;
  const entry = entries.get(archived) ?? createDirectory(client, scope, archived);
  entries.set(archived, entry);
  return entry;
}

function createDirectory(client: Transport, scope: string, archived: boolean) {
  const observers = new Set<() => void>();
  let state = loading;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  let inFlight = false;
  let again = false;
  const read = () => scope === directoryScope(client) ? state : empty;
  const publish = (next: Snapshot) => {
    state = next;
    for (const notify of observers) notify();
  };
  const reload = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!observers.size || scope !== directoryScope(client)) return;
    if (inFlight) { again = true; return; }
    inFlight = true;
    const ticket = ++generation;
    if (!state.refreshing) publish({ ...state, refreshing: true });
    const finish = (next: Snapshot) => {
      if (generation !== ticket) return;
      inFlight = false;
      if (scope !== directoryScope(client)) { publish(empty); return; }
      publish(next);
      if (again) { again = false; reload(); }
    };
    void client.call('thread.list', { includeArchived: archived }).then(
      data => finish({ ...empty, data }),
      cause => finish({ ...empty, error: cause instanceof Error ? cause : new Error(String(cause)) }),
    );
  };
  const subscribe = (notify: () => void) => {
    observers.add(notify);
    if (observers.size === 1) {
      detach = client.subscribe(event => {
        if (event.type === 'connection.health') {
          if (scope !== directoryScope(client)) {
            generation++;
            clearTimeout(timer);
            timer = undefined;
            inFlight = again = false;
            publish(empty);
          } else if (event.state === 'online') reload();
        }
        // 从第一次变动开始计时，持续输出不会让列表无限等待。
        if (event.type === 'thread.changed' && !timer) timer = setTimeout(reload, 180);
      });
      reload();
    }
    return () => {
      observers.delete(notify);
      if (observers.size) return;
      detach?.();
      detach = undefined;
      clearTimeout(timer);
      timer = undefined;
      generation++;
      inFlight = again = false;
      state = loading;
    };
  };
  return { read, subscribe, reload };
}
