import type { InboxEntry, InboxResponse, ThreadSummary, Transport } from '../../../lib/transport.ts';

type Thread = Pick<ThreadSummary, 'id' | 'environmentId'>;
type Connection = Pick<Transport, 'session'>;
type WorkMode = import('@marina/contracts').WorkMode;
type State = { text: string; sending: boolean; retryId?: string; mode?: WorkMode };
const empty: State = { text: '', sending: false };

// 只留在当前标签页的内存里。连接释放后一起回收，不把文件、引用、目标提供方或授权存入草稿。
const stores = new WeakMap<Connection, Map<string, BufferState>>();
type BufferState = { value: State; listeners: Set<() => void> };

export function composerDraft(connection: Connection, thread: Thread | null) {
  return draft(connection, thread && [thread.environmentId, thread.id]);
}

type Request = Pick<InboxEntry, 'environmentId' | 'threadId' | 'id' | 'kind' | 'requestId'>;

export function requestDraft(connection: Connection, item?: Request) {
  return draft(connection, item ? [item.environmentId, item.threadId, item.kind, item.id, item.requestId] : null, true);
}

// 详情和收件箱可以在回执返回前相互切换。同一请求只提交一次，失败保留原文，不自动重放。
export async function resolveRequest(connection: Transport, item: InboxEntry, response: InboxResponse) {
  const buffer = requestDraft(connection, item);
  const finish = buffer.begin(buffer.read().text);
  if (!finish) return;
  try {
    await connection.call('inbox.resolve', { itemId: item.id, response });
    finish(true);
  } catch (error) {
    finish(false);
    throw error;
  }
}

function draft(connection: Connection, source: (string | undefined | null)[] | null, allowChoice = false) {
  let store = stores.get(connection);
  if (!store) {
    store = new Map();
    stores.set(connection, store);
  }
  const drafts = store;
  const key = source && JSON.stringify([connection.session?.id, ...source]);
  const current = (): BufferState | undefined => key ? drafts.get(key) : undefined;
  const read = () => current()?.value ?? empty;
  const acquire = () => {
    const entry = current() ?? { value: empty, listeners: new Set<() => void>() };
    if (key) drafts.set(key, entry);
    return entry;
  };
  const prune = (entry: BufferState) => {
    if (key && !entry.listeners.size && entry.value === empty && current() === entry) drafts.delete(key);
  };
  const publish = (value: State) => {
    if (!key) return;
    const entry = acquire();
    entry.value = value;
    for (const notify of entry.listeners) notify();
    prune(entry);
  };
  return {
    read,
    subscribe(notify: () => void) {
      const entry = acquire();
      entry.listeners.add(notify);
      return () => { entry.listeners.delete(notify); prune(entry); };
    },
    setMode(mode: WorkMode) {
      const state = read();
      if (!state.sending && state.mode !== mode) publish({ text: state.text, sending: false, mode });
    },
    edit(text: string) {
      const state = read();
      if (!state.sending && state.text !== text) publish(text || state.mode ? { text, sending: false, ...(state.mode ? {mode: state.mode} : {}) } : empty);
    },
    // 切到变更页再返回时，新的输入框仍然等待同一份回执。迟到的回执只能结算自己。
    begin(text: string) {
      const state = read();
      if (!key || state.sending || state.text !== text || (!allowChoice && !text.trim())) return null;
      const pending: State = { text, sending: true, ...(state.mode ? {mode: state.mode} : {}) };
      publish(pending);
      return (sent: boolean, retryId?: string) => {
        if (read() === pending) publish(sent || !text ? empty : { ...pending, sending: false, retryId });
      };
    },
  };
}
