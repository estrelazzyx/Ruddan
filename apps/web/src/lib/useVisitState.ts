import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { useTransport } from '../app/transportContext.ts';
import { overlayChanged, subscribe } from './overlay-history.ts';
import type { Transport } from './transport.ts';

// 历史记录只有标识。刷新后内存为空，不能从历史记录读出正文、检索词或目录。
const page = performance.timeOrigin;
let nextVisit = 0;
function visit(): string | null {
  const id = history.state?.marinaVisit;
  return typeof id === 'string' ? id : null;
}

function cell<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    read: () => value,
    write(next: T) {
      if (Object.is(value, next)) return;
      value = next;
      for (const notify of listeners) notify();
    },
  };
}

const visits = new WeakMap<Transport, Map<string, Map<string, unknown>>>();

function fieldFor<T>(connection: Transport, key: string, field: string, initial: T) {
  let entries = visits.get(connection);
  if (!entries) visits.set(connection, entries = new Map());
  const fields = entries.get(key) ?? new Map<string, unknown>();
  entries.delete(key);
  entries.set(key, fields);
  if (entries.size > 50) entries.delete(entries.keys().next().value!);
  if (!fields.has(field)) fields.set(field, cell(initial));
  return fields.get(field) as ReturnType<typeof cell<T>>;
}

/** 同一历史位置内共享字段。输入不会写历史或触发导航，迟到的回执只更新原位置。 */
export function useVisitState<T>(field: string, initial: T, scope = '', anchor: 'visit' | 'thread' = 'visit'): [T, (value: T) => void] {
  const connection = useTransport();
  const at = useSyncExternalStore(subscribe, visit, () => null);
  // 在侧栏切换不同子对话会生成新历史条目。协作草稿与回执只跟当前会话、对话与权限走。
  const session = connection.session;
  const id = anchor === 'visit' ? at :
    JSON.stringify(['thread', session?.guestThreadId, session && [...session.scopes].sort()]);
  const key = JSON.stringify([connection.session?.id, 'environmentId' in connection && connection.environmentId, id, scope]);
  const state = useMemo(() => id === null ? cell(initial) : fieldFor(connection, key, field, initial),
    [connection, key, field, initial, id]);
  useLayoutEffect(() => {
    if (id !== null || visit() !== null) return;
    try {
      history.replaceState({ ...history.state, marinaVisit: page + '-' + ++nextVisit }, '');
      overlayChanged();
    } catch { /* 禁止写历史时保留当前组件内的编辑。 */ }
  }, [id]);
  return [useSyncExternalStore(state.subscribe, state.read, state.read), state.write];
}
