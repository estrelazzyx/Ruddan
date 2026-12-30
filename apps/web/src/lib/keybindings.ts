import { useSyncExternalStore } from 'react';

export const defaultKeys = {
  settings: 'mod+,', sidebar: 'mod+b', terminal: 'mod+`', compose: 'mod+shift+e',
  findMessages: 'mod+shift+f', model: 'mod+shift+m', newChat: 'mod+alt+n', details: '', board: '', changes: '', alerts: '',
};
export type KeyAction = keyof typeof defaultKeys;
export type KeyMap = Record<KeyAction, string>;
export const keyActions = Object.keys(defaultKeys) as KeyAction[];
const storage = 'ruddan.shortcuts.v1';
const listeners = new Set<() => void>();
let cache: KeyMap | null = null;
let inMemory = false;

type Stroke = Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey'>;
export function chord(event: Stroke) {
  if ((!event.metaKey && !event.ctrlKey) || (event.metaKey && event.ctrlKey)) return '';
  const main = /^Key[A-Z]$|^Digit\d$/.test(event.code) ? event.code.slice(-1)
    : event.code === 'Backquote' ? '`' : event.code === 'Comma' ? ',' : event.key;
  if (!/^[a-z0-9,.;`\[\]\/\-]$/i.test(main)) return '';
  return 'mod+' + (event.altKey ? 'alt+' : '') + (event.shiftKey ? 'shift+' : '') + main.toLowerCase();
}

export function validKey(key: string) {
  if (key === '') return true;
  if (!/^mod\+(alt\+)?(shift\+)?[a-z0-9,.;`\[\]\/\-]$/.test(key)) return false;
  return !/^mod\+([ackvwxzrfntlqypsohjgu0123456789\[\]\-]|shift\+[inrtwzpc]|alt\+[icj])$/.test(key);
}

export function shortcutLabel(key: string) {
  const mac = typeof navigator !== 'undefined' && /Mac|iPad|iPhone/.test(navigator.platform);
  return key.replace('mod+', mac ? '⌘ ' : 'Ctrl + ').replace('alt+', mac ? '⌥ ' : 'Alt + ')
    .replace('shift+', mac ? '⇧ ' : 'Shift + ').replace(/[a-z]$/, k => k.toUpperCase());
}

export function parseKeys(value: unknown): KeyMap {
  const result = { ...defaultKeys };
  if (!value || typeof value !== 'object') return result;
  const entries = value as Record<string, unknown>;
  for (const action of keyActions) {
    const key = entries[action];
    if (typeof key === 'string' && validKey(key)) result[action] = key;
  }
  // 旧版已把这组键分给其他操作时，原有绑定优先。
  if (!('findMessages' in entries) && keyActions.some(id => id !== 'findMessages' && result[id] === result.findMessages)) {
    result.findMessages = '';
  }
  const active = Object.values(result).filter(Boolean);
  return active.length === new Set(active).size ? result : { ...defaultKeys };
}

function read() {
  if (cache) return cache;
  try { return cache = parseKeys(JSON.parse(localStorage.getItem(storage) ?? 'null')); }
  catch { return cache = { ...defaultKeys }; }
}
function publish() { for (const notify of listeners) notify(); }
function onStorage(e: StorageEvent) {
  if (inMemory || (e.key && e.key !== storage)) return;
  cache = null;
  publish();
}

export function saveKeys(action?: KeyAction, key?: string) {
  if (!inMemory) cache = null;
  const current = read();
  if (action && key) {
    const conflict = keyActions.find(a => a !== action && current[a] === key);
    if (conflict) return conflict;
    if (!validKey(key)) return 'reserved';
  }
  cache = action ? { ...current, [action]: key ?? '' } : { ...defaultKeys };
  try {
    localStorage.setItem(storage, JSON.stringify(cache));
    inMemory = false;
  } catch { inMemory = true; }
  publish();
  return inMemory ? 'memory' : null;
}

function subscribe(fn: () => void) {
  if (!listeners.size) {
    if (!inMemory) cache = null;
    window.addEventListener('storage', onStorage);
  }
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (!listeners.size) window.removeEventListener('storage', onStorage);
  };
}
export function useKeyMap() { return useSyncExternalStore(subscribe, read, read); }
