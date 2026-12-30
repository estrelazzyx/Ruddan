import { useMemo, useSyncExternalStore } from 'react';
import { useTransport } from '../../../app/transport.tsx';
import { defaults, readSidebar, sidebarScope, type Sidebar } from './preferences.ts';

function createStore(key: string, legacy: boolean) {
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach(listener => listener());
  let memoryOnly = false;
  const read = () => {
    try { return readSidebar(localStorage.getItem(key), legacy ? localStorage.getItem('marina.sidebar.view') : null); }
    catch { memoryOnly = true; return defaults; }
  };
  let value = read();
  const storage = (event: StorageEvent) => {
    if (memoryOnly || (event.key !== key && event.key !== null)) return;
    value = read();
    emit();
  };
  return {
    get: () => value,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        if (!memoryOnly) value = read();
        window.addEventListener('storage', storage);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) window.removeEventListener('storage', storage);
      };
    },
    update(change: Partial<Sidebar>) {
      value = { ...value, ...change };
      try { localStorage.setItem(key, JSON.stringify(value)); memoryOnly = false; }
      catch { memoryOnly = true; }
      emit();
    },
    temporary: () => memoryOnly,
  };
}

const stores = new Map<string, ReturnType<typeof createStore>>();
const inactive = { get: () => defaults, subscribe: () => () => {}, update: (_: Partial<Sidebar>) => {}, temporary: () => false };

export function useSidebar() {
  const client = useTransport();
  const subscribe = useMemo(() => (notify: () => void) => client.subscribe(event => {
    if (event.type === 'connection.health') notify();
  }), [client]);
  const id = useSyncExternalStore(subscribe, () => sidebarScope(client));
  let store: ReturnType<typeof createStore> = inactive;
  if (id) {
    store = stores.get(id) ?? createStore('marina.sidebar.v2.' + id, !client.session && client.kind === 'live');
    stores.set(id, store);
  }
  const prefs = useSyncExternalStore(store.subscribe, store.get);
  return { prefs, update: store.update, id, temporary: store.temporary() };
}
