import type { SavedReview } from './reviews.ts';
import type { ThreadEvent, ThreadSummary } from '../../lib/transport.ts';

export interface Owner { environmentId: string; sessionId: string | null }
export interface SavedMessage { role: 'user' | 'assistant'; text: string }
export interface SavedThread {
  id: string;
  title: string;
  savedAt: number;
  seq: number;
  updatedAt: number;
  messages: SavedMessage[];
  partial: boolean;
}
export interface Library extends Owner {
  expiresAt: number;
  threads: SavedThread[];
  /** 旧版记录只有会话，此字段缺省表示已开启。 */
  saveMessages?: boolean;
  reviews?: SavedReview[];
}
export const MAX_AGE = 24 * 60 * 60_000;
const MAX_TEXT = 64_000;
const MAX_THREADS = 12;

export function sameOwner(a: Owner, b: Owner): boolean {
  return a.environmentId === b.environmentId && a.sessionId === b.sessionId;
}

export function forReading(data: Library | null, device: Owner | null, now: number): Library | null {
  if (!data || data.expiresAt <= now || (device ? !sameOwner(data, device) : data.sessionId !== null)) return null;
  return { ...data, threads: data.saveMessages === false ? [] : data.threads.filter(t => t.savedAt + MAX_AGE > now),
    ...(data.reviews && { reviews: data.reviews.filter(r => r.savedAt + MAX_AGE > now) }) };
}

/** 只摘取文字，工具、终端、附件、路径、传输凭据都不从事件或摘要复制。 */
export function snapshot(thread: Pick<ThreadSummary, 'id' | 'title' | 'updatedAt' | 'lastSeq'>,
  events: readonly ThreadEvent[], now: number): SavedThread | null {
  const latest = events.at(-1);
  if (!latest || latest.seq < thread.lastSeq) return null;
  const messages: SavedMessage[] = [];
  let remaining = MAX_TEXT;
  let partial = events[0]?.seq !== 1;
  let delta = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.threadId !== thread.id) return null;
    const p = event.payload;
    if (p.type !== 'user.message' && p.type !== 'text.delta') { delta = false; continue; }
    if (remaining === 0 || messages.length >= 100) { partial = true; break; }
    const text = p.text.slice(-remaining);
    if (text.length < p.text.length) partial = true;
    remaining -= text.length;
    if (p.type === 'text.delta' && delta) messages[messages.length - 1]!.text = text + messages[messages.length - 1]!.text;
    else messages.push({ role: p.type === 'text.delta' ? 'assistant' : 'user', text });
    delta = p.type === 'text.delta';
  }
  if (!messages.length) return null;
  return { id: thread.id, title: thread.title.slice(0, 200), seq: latest.seq,
    updatedAt: thread.updatedAt, savedAt: now, messages: messages.reverse(), partial };
}

export function mergeSnapshot(data: Library | null, owner: Owner, entry: SavedThread): Library | null {
  if (!data || data.saveMessages === false || !sameOwner(data, owner) || data.expiresAt <= entry.savedAt) return data;
  const old = data.threads.find(t => t.id === entry.id);
  if (old && (old.seq > entry.seq || (old.seq === entry.seq && (old.updatedAt > entry.updatedAt ||
    (old.updatedAt === entry.updatedAt && old.savedAt > entry.savedAt))))) return data;
  return { ...data, threads: [entry, ...data.threads.filter(t => t.id !== entry.id && t.savedAt + MAX_AGE > entry.savedAt)].slice(0, MAX_THREADS) };
}

// 同一个读写事务内核对归属和版本。其他标签页关闭缓存后，迟到的保存不会重新开启它。
export async function library(update?: (current: Library | null) => Library | null): Promise<Library | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('marina.offline', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('library');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<Library | null>((resolve, reject) => {
      const txn = db.transaction('library', update ? 'readwrite' : 'readonly');
      const store = txn.objectStore('library');
      const get = store.get('current');
      let result: Library | null = null;
      get.onsuccess = () => {
        const old: Library | null = get.result ?? null;
        result = update ? update(old) : old;
        if (result !== old) {
          if (result) store.put(result, 'current');
          else store.delete('current');
        }
      };
      txn.oncomplete = () => resolve(result);
      txn.onabort = () => reject(txn.error);
    });
  } finally { db.close(); }
}
