import { DispatchError, validateJobs, type Job } from './queue.ts';

export interface Outbox {
  update<T>(edit: (jobs: Job[]) => T): Promise<T>;
  read(): Promise<Job[]>;
}

const database = 'ruddan.dispatch';
const channelName = database + '.change';
const table = 'outbox';
const tabs = new Map<string, Job[]>();

export function tabOnly(storageFailed: boolean, allTemporary: boolean) {
  try { return !globalThis.indexedDB || (storageFailed && allTemporary); }
  catch { return true; }
}

export function hasTabRows(owner: string) {
  return !!tabs.get(owner)?.length;
}

// 无法持久保存的配对只在当前标签页排队，不把正文写到其他连接的存储里。
export function tabOutbox(owner: string): Outbox {
  const read = () => structuredClone(tabs.get(owner) ?? []);
  return {
    read: async () => read(),
    async update<T>(edit: (rows: Job[]) => T) {
      const rows = read();
      const result = edit(rows);
      if (rows.length) tabs.set(owner, structuredClone(trim(rows)));
      else tabs.delete(owner);
      return result;
    },
  };
}

function trim(rows: Job[]) {
  // 不静默清空未送达项。已确认的回执不再保存任务正文和工作目录。
  const sent = rows.filter(row => row.state === 'sent').slice(-20);
  const result = rows.filter(row => row.state !== 'sent' || sent.includes(row));
  validateJobs(result);
  return result;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(database, 1);
    let failed = false;
    const timeout = setTimeout(fail, 5000);
    function fail() {
      failed = true;
      clearTimeout(timeout);
      reject(new DispatchError('storage'));
    }
    req.onupgradeneeded = () => { req.result.createObjectStore(table); };
    req.onsuccess = () => {
      clearTimeout(timeout);
      if (failed) req.result.close();
      else resolve(req.result);
    };
    req.onerror = req.onblocked = fail;
  });
}

// 标签页之间只广播“已变动”。读取、核对旧版本和替换位于同一个 readwrite 事务。
export function savedOutbox(owner: string): Outbox {
  async function transaction<T>(edit?: (rows: Job[]) => T): Promise<T> {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(table, edit ? 'readwrite' : 'readonly');
        const store = tx.objectStore(table);
        const get = store.get(owner);
        let result: T;
        let temporary: Job[] | undefined;
        tx.oncomplete = () => {
          // 临时连接与已保存连接并存时，按目的地分别保序。持久部分完成提交后才替换内存部分。
          if (temporary?.length) tabs.set(owner, temporary);
          else if (temporary) tabs.delete(owner);
          resolve(result);
        };
        tx.onabort = () => reject(new DispatchError('storage'));
        get.onsuccess = () => {
          try {
            const saved: unknown = get.result === undefined ? [] : get.result;
            validateJobs(saved);
            if (saved.some(item => item.temporary)) throw new DispatchError('storage');
            const rows = [...saved, ...structuredClone(tabs.get(owner) ?? [])];
            if (!edit) { result = rows as T; return; }
            result = edit(rows);
            const items = trim(rows);
            temporary = structuredClone(items.filter(item => item.temporary));
            const durable = items.filter(item => !item.temporary);
            if (durable.length === saved.length && durable.every((row, i) => row === saved[i])) return;
            if (durable.length) store.put(durable, owner);
            else store.delete(owner);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
      });
    } finally { db.close(); }
  }
  return {
    read: () => transaction<Job[]>(),
    async update<T>(edit: (rows: Job[]) => T) {
      const result = await transaction(edit);
      // 事务已完成。后台窗口不允许通信时，不能把提示失败误报为写入失败。
      const channel = listen();
      try { channel?.postMessage('changed'); } catch { /* 激活窗口时重新读取。 */ }
      finally { channel?.close(); }
      return result;
    },
  };
}

function listen() {
  try { return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(channelName); }
  catch { return null; }
}

export function onQueueChange(reload: () => void) {
  const channel = listen();
  if (channel) channel.onmessage = reload;
  window.addEventListener('pageshow', reload);
  window.addEventListener('focus', reload);
  return () => {
    window.removeEventListener('focus', reload);
    window.removeEventListener('pageshow', reload);
    channel?.close();
  };
}
