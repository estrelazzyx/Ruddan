/**
 * 已配对设备的凭据（FR-RMT-04、07）：长效令牌、会话标识，和设备证明密钥的私钥。
 *
 * 存在这个浏览器自己的 IndexedDB 里，按来源隔离：别的网站读不到，别的浏览器也读不到。
 * 私钥是不可导出的对象（见 lib/device-key.ts），原样存取，字节从头到尾不经过页面里的脚本。
 * 这里存的任何东西都不进日志、不进诊断包。
 *
 * 浏览器不让存（隐私模式、配额满、存储被关）时退回到只在内存里：这一次打开期间照常用，
 * 关掉页面就得重新配对。persistent 如实报出是哪一种。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { DeviceRoute } from './browser-routes.ts';
import type { DeviceRole, Scope } from './transport.ts';

export interface DeviceCredential {
  /** 配对时的那个环境。之后每次连接先核对还是它，才发令牌（FR-SEC-07）。 */
  environmentId: string;
  /** 这条会话的标识：设备证明是对它签名的。 */
  sessionId: string;
  /** 长效令牌。 */
  token: string;
  /** 设备证明公钥，base64url 的 32 字节。 */
  publicKey: string;
  /** 这台设备在主机那边的记录，只用来给人看。 */
  device: { id: string; name: string; role: DeviceRole; scopes: Scope[] };
  /** 私钥存下来的形式；恢复不出能签名的密钥时就得重新配对。 */
  key: unknown;
  pairedAt: number;
  routes?: DeviceRoute[];
}

/** 凭据落在哪。测试里换成内存实现；浏览器里是 IndexedDB。 */
export interface CredentialBacking {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
  erase(): Promise<void>;
}

export interface CredentialStore {
  /** 关掉页面之后还记不记得这次配对。存不进去时会在保存之后变成 false。 */
  readonly persistent: boolean;
  load(): Promise<DeviceCredential | null>;
  /** 保存并在本次打开期间立即生效；写不进浏览器存储时不报错，只是 persistent 变成 false。 */
  save(credential: DeviceCredential): Promise<void>;
  clear(): Promise<void>;
}

const TOKEN = /^[A-Za-z0-9_-]{16,512}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROLES: readonly string[] = ['viewer', 'responder', 'controller'];

/** 只认形状正确的记录：存坏了的、旧版本留下的一律当作没有。 */
export function asCredential(value: unknown): DeviceCredential | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const device = record.device as Record<string, unknown> | null | undefined;
  if (typeof device !== 'object' || device === null) return null;
  if (typeof record.environmentId !== 'string' || !ID.test(record.environmentId)) return null;
  if (typeof record.sessionId !== 'string' || !ID.test(record.sessionId)) return null;
  if (typeof record.token !== 'string' || !TOKEN.test(record.token)) return null;
  if (typeof record.publicKey !== 'string' || !TOKEN.test(record.publicKey)) return null;
  if (typeof device.id !== 'string' || typeof device.name !== 'string') return null;
  if (typeof device.role !== 'string' || !ROLES.includes(device.role)) return null;
  if (!Array.isArray(device.scopes) || !device.scopes.every((scope) => typeof scope === 'string')) return null;
  if (typeof record.pairedAt !== 'number' || !Number.isFinite(record.pairedAt)) return null;
  return {
    environmentId: record.environmentId,
    sessionId: record.sessionId,
    token: record.token,
    publicKey: record.publicKey,
    device: { id: device.id, name: device.name, role: device.role as DeviceRole, scopes: device.scopes as Scope[] },
    key: record.key,
    pairedAt: record.pairedAt,
    ...(Array.isArray(record.routes) ? { routes: record.routes } : {}),
  };
}

class OpenTimeout extends Error {}

export function createCredentialStore(backing: CredentialBacking | null): CredentialStore {
  let current: DeviceCredential | null = null;
  let persistent = backing !== null;
  // 保存或清除过一次就加一：之后才读完的那次初始读取不许把新结果盖掉。
  let changes = 0;
  let retryRead = false;
  const read = (initial: boolean) => backing === null
    ? Promise.resolve()
    : backing.read().then((value) => { if (changes === 0) current = asCredential(value); },
      error => { retryRead = initial && error instanceof OpenTimeout; });
  let ready = read(true);
  return {
    get persistent(): boolean {
      return persistent;
    },
    async load() {
      // 冷启动时浏览器可能尚未打开存储。下一次读取才重试一次，保存或清除后不再读取旧记录。
      if (retryRead && changes === 0) {
        retryRead = false;
        ready = read(false);
      }
      await ready;
      return current;
    },
    async save(credential) {
      const revision = ++changes;
      current = credential;
      if (backing === null) return;
      try {
        await backing.write(credential);
        if (changes === revision) persistent = true;
      } catch {
        // 这一次打开期间还能用；关掉页面就得重新配对。
        if (changes === revision) persistent = false;
      }
    },
    async clear() {
      changes += 1;
      current = null;
      if (backing === null) return;
      try {
        await backing.erase();
      } catch {
        // 没删掉就再试一次；还是不行就如实报错——否则下次打开这台设备又自己连回去，像是没取消过。
        await backing.erase();
      }
    },
  };
}

const DATABASE = 'marina.device';
const STORE = 'credential';
const RECORD = 'current';
/** 打开数据库的上限。被别的页面占着版本时不一直等。 */
const OPEN_TIMEOUT_MS = 3_000;

/**
 * 浏览器里的存储。没有 IndexedDB（或者一打开就失败）时返回 null，调用方退回到只在内存里。
 * 真正的读写失败在用到的时候才报出来。
 */
function openDatabase(indexed: IDBFactory, timeoutMs: number): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexed.open(DATABASE, 1);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new OpenTimeout('打开浏览器存储超时'));
    }, timeoutMs);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      // 已经按超时处理过了：别留一条开着的连接占着版本。
      if (settled) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => {
      clearTimeout(timer);
      settled = true;
      reject(request.error ?? new Error('打不开浏览器存储'));
    };
    request.onblocked = () => {
      clearTimeout(timer);
      settled = true;
      reject(new Error('浏览器存储正被另一个页面占着'));
    };
  });
}

function deviceRecords(indexed: IDBFactory | undefined, timeoutMs: number) {
  if (!indexed) return null;
  // 并发操作共用一次打开。只有超时才允许下一次操作重开，禁用存储等明确失败仍降级到内存。
  let database: Promise<IDBDatabase> | undefined;
  const connect = () => {
    const pending = openDatabase(indexed, timeoutMs);
    pending.catch(error => {
      if (error instanceof OpenTimeout && database === pending) database = undefined;
    });
    return pending;
  };
  database = connect();
  const run = <T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => (database ??= connect()).then((db) => new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    let result: T | undefined;
    action(transaction.objectStore(STORE)).onsuccess = (event) => { result = (event.target as IDBRequest<T>).result; };
    transaction.oncomplete = () => { resolve(result as T); };
    transaction.onabort = transaction.onerror = () => { reject(transaction.error ?? new Error('浏览器存储读写失败')); };
  }));
  return run;
}

export function indexedDbBacking(indexed: IDBFactory | undefined, timeoutMs: number = OPEN_TIMEOUT_MS): CredentialBacking | null {
  const run = deviceRecords(indexed, timeoutMs);
  if (!run) return null;
  return {
    read: () => run('readonly', (store) => store.get(RECORD)),
    write: (value) => run('readwrite', (store) => store.put(value, RECORD)).then(() => undefined),
    erase: () => run('readwrite', (store) => store.delete(RECORD)).then(() => undefined),
  };
}

export const newNoticeKey = () => crypto.randomUUID().replaceAll('-', '');
export const isNoticeKey = (key: unknown): key is string => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key);

/** 附加环境按当前主机和登录会话隔离。每个环境一条记录，多个窗口增删时互不覆盖。 */
export function linkedDeviceRecords(environmentId: string, sessionId: string | null) {
  let indexed: IDBFactory | undefined;
  try { indexed = globalThis.indexedDB; } catch { return null; }
  const run = deviceRecords(indexed, OPEN_TIMEOUT_MS);
  if (!run) return null;
  const prefix = 'inbox:' + JSON.stringify([environmentId, sessionId]) + ':';
  return {
    list: (): Promise<unknown[]> => run('readwrite', store => {
      const request = store.getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      // 已配对的旧记录可能还没有通知分组号。与读取放在同一事务，多个窗口共用同一个号。
      request.addEventListener('success', () => {
        for (const entry of request.result) {
          if (isNoticeKey(entry?.noticeKey)) continue;
          const credential = asCredential(entry?.credential);
          if (!credential) continue;
          const key = prefix + credential.environmentId;
          const current = store.get(key);
          current.addEventListener('success', () => {
            if (current.result?.credential?.sessionId !== credential.sessionId) return;
            entry.noticeKey = newNoticeKey();
            store.put({ ...current.result, noticeKey: entry.noticeKey }, key);
          });
        }
      });
      return request;
    }),
    save: (name: string, url: string, credential: DeviceCredential, noticeKey: string) => run('readwrite', store =>
      store.put({ name, url, credential, noticeKey }, prefix + credential.environmentId)),
    // 旧标签页的移除或撤销通知可能晚于重新配对。在同一事务中核对会话再删除。
    erase: (id: string, expectedSession: string) => run('readwrite', store => {
      const key = prefix + id;
      const request = store.get(key);
      request.addEventListener('success', () => {
        if (request.result?.credential?.sessionId === expectedSession) store.delete(key);
      });
      return request;
    }).then(() => undefined),
  };
}

/** 页面里用的那个存储；拿不到浏览器存储时是只在内存里的那一个。 */
export function browserCredentialStore(): CredentialStore {
  let indexed: IDBFactory | undefined;
  try {
    indexed = globalThis.indexedDB;
  } catch {
    // 受限浏览器可能在读取属性时就抛出 SecurityError。
    return createCredentialStore(null);
  }
  return createCredentialStore(indexedDbBacking(indexed));
}
