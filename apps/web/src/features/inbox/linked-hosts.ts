import { browserConnection, type Access, type PairHost } from '../../lib/browser-pair.ts';
import { listenForResume } from '../../lib/browser-resume.ts';
import { routeAddress } from '../../lib/browser-routes.ts';
import { asCredential, createCredentialStore, isNoticeKey, linkedDeviceRecords, newNoticeKey, type DeviceCredential } from '../../lib/device-credential.ts';
import type { LiveTransport } from '../../lib/live-transport.ts';

export interface LinkedHost {
  id: string;
  name: string;
  url: string;
  transport: LiveTransport;
  /** 只在此浏览器使用的随机分组号，系统的通用横幅不含主机、会话或设备标识。 */
  noticeKey: string;
  state: 'connecting' | 'online' | 'offline' | 'revoked' | 'blocked';
  temporary: boolean;
  /** 仅用于将浏览器里的排队任务绑定到这次配对。在线写入仍要校验当前连接。 */
  dispatchSession?: string;
}
export interface SavedHost { name: string; url: string; credential: DeviceCredential; noticeKey?: string }
export interface HostSnapshot { hosts: LinkedHost[]; loading: boolean; storageFailed: boolean }

export function savedHost(value: unknown, primary: string, rootId: string): SavedHost | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Partial<SavedHost>;
  if (typeof entry.url !== 'string' || typeof entry.name !== 'string') return null;
  const url = routeAddress(entry.url, primary);
  const credential = asCredential(entry.credential);
  if (!url || !credential || credential.environmentId === rootId || url === primary) return null;
  const key = entry.noticeKey;
  return { name: entry.name, url, credential,
    ...(isNoticeKey(key) ? { noticeKey: key } : {}) };
}

/** 不携带任何设备信息，只确认对端确实是可配对的远程网关。结束后马上释放探测连接。 */
export function inspectHost(url: string, signal: AbortSignal): Promise<PairHost> {
  return new Promise((resolve, reject) => {
    const abort = () => finish();
    const finish = (host?: PairHost) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      live.dispose();
      if (host) resolve(host);
      else reject(new Error('无法确认配对主机'));
    };
    const live = browserConnection(url, createCredentialStore(null), access => {
      finish(access.state === 'pair' && access.reason === 'unpaired' ? access.host : undefined);
    }, { remoteOnly: true });
    const timer = setTimeout(abort, 8500);
    if (signal.aborted) abort();
    else {
      signal.addEventListener('abort', abort, { once: true });
      live.connect();
    }
  });
}

interface Connection {
  host: LinkedHost;
  sessionId: string;
  dispose: () => void;
}

/** 每个环境独享一条现有的设备连接，单独重试。目录仅向本机其他标签页发送变更提示。 */
export function hostDirectory(rootId: string, rootSession: string | null, primary: string) {
  const records = linkedDeviceRecords(rootId, rootSession);
  const connections = new Map<string, Connection>();
  const subscribers = new Set<() => void>();
  let snapshot: HostSnapshot = { hosts: [], loading: true, storageFailed: false };
  let active = false;
  let revision = 0;
  let channel: BroadcastChannel | null = null;
  const refresh = (patch: Partial<HostSnapshot> = {}) => {
    if (!active) return;
    snapshot = { ...snapshot, ...patch, hosts: [...connections.values()].map(c => c.host) };
    for (const notify of subscribers) notify();
  };
  const changed = () => channel?.postMessage('changed');
  function drop(id: string) {
    const current = connections.get(id);
    connections.delete(id);
    current?.dispose();
  }
  function attach(entry: SavedHost, temporary: boolean) {
    const { credential, url, name } = entry;
    const id = credential.environmentId;
    const store = createCredentialStore(null);
    void store.save(credential);
    const update = (state: LinkedHost['state']) => {
      if (connections.get(id) !== connection || state === connection.host.state) return;
      connection.host = { ...connection.host, state };
      refresh();
    };
    const accessChanged = (access: Access) => {
      if (connections.get(id) !== connection) return;
      if (access.state === 'ready' && access.remote && live.environmentId === id) {
        update('online');
        return;
      }
      const revoked = access.state === 'pair' && access.reason === 'unauthorized';
      update(revoked ? 'revoked' : 'blocked');
      connection.dispose();
      if (revoked && !temporary) {
        void records?.erase(id, connection.sessionId).then(changed, () => refresh({ storageFailed: true }));
      }
    };
    const live = browserConnection(url, store, accessChanged, { remoteOnly: true });
    const unsubscribe = live.subscribe(event => {
      if (event.type === 'connection.health' && event.state !== 'online' && connection.host.state === 'online') update('offline');
    });
    const slow = setTimeout(() => { if (connection.host.state === 'connecting') update('offline'); }, 5000);
    const resume = listenForResume(() => live.resume?.());
    const connection: Connection = {
      host: { id, url, name, transport: live, state: 'connecting', temporary, noticeKey: entry.noticeKey ?? newNoticeKey(),
        dispatchSession: credential.device.scopes.includes('terminal:operate') &&
          credential.device.scopes.includes('thread:write') && credential.device.scopes.includes('thread:read') &&
          credential.device.scopes.includes('env:read') && credential.device.scopes.includes('provider:read')
          ? credential.sessionId : undefined },
      sessionId: credential.sessionId,
      dispose: () => { clearTimeout(slow); unsubscribe(); resume(); live.dispose(); void store.clear(); },
    };
    connections.set(id, connection);
    live.connect();
  }

  async function reload() {
    const expected = ++revision;
    let list: unknown[];
    try { list = (await records?.list()) ?? []; }
    catch {
      if (active && revision === expected) refresh({ loading: false, storageFailed: true });
      return;
    }
    if (!active || revision !== expected) return;
    const saved = new Map<string, SavedHost>();
    for (const raw of list) {
      const valid = savedHost(raw, primary, rootId);
      if (valid) saved.set(valid.credential.environmentId, valid);
    }
    for (const [id, connection] of connections) {
      if (!connection.host.temporary && !saved.has(id) && connection.host.state !== 'revoked') drop(id);
    }
    for (const [id, entry] of saved) {
      if (connections.get(id)?.sessionId === entry.credential.sessionId) continue;
      drop(id);
      attach(entry, false);
    }
    refresh({ loading: false });
  }

  return {
    rootId, primary,
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) { subscribers.add(notify); return () => { subscribers.delete(notify); }; },
    open() {
      active = true;
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('marina.inbox.hosts');
        channel.onmessage = () => void reload();
      }
      void reload();
      return () => {
        active = false;
        revision++;
        channel?.close();
        channel = null;
        for (const id of connections.keys()) drop(id);
      };
    },
    async add(entry: SavedHost) {
      const checked = savedHost(entry, primary, rootId);
      if (!checked || !active) throw new Error('无法添加环境');
      const { credential, name, url } = checked;
      const id = credential.environmentId;
      const prior = connections.get(id);
      if (prior && !['revoked', 'blocked'].includes(prior.host.state)) throw new Error('该环境已连接');
      let temporary = !records;
      checked.noticeKey = newNoticeKey();
      try { await records?.save(name, url, credential, checked.noticeKey); } catch { temporary = true; }
      if (!active) return;
      revision++;
      drop(id);
      attach(checked, temporary);
      refresh({ loading: false });
      if (!temporary) changed();
    },
    async remove(id: string) {
      const current = connections.get(id);
      if (!current) return;
      if (!current.host.temporary) await records?.erase(id, current.sessionId);
      if (!active || connections.get(id) !== current) return;
      revision++;
      drop(id);
      refresh();
      if (!current.host.temporary) {
        changed();
        void reload();
      }
    },
  };
}
export type HostDirectory = ReturnType<typeof hostDirectory>;
