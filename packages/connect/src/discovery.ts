/**
 * 局域网发现：服务端每隔几秒往局域网广播一封很短的信，客户端据此知道「这个网里有谁」。
 *
 * **信里没有任何秘密，也没有任何东西是可信的。** UDP 广播谁都能发，所以：
 * - 信里只有环境标识、名字、端口与协议版本——都是 env.describe 本来就公开的东西。
 * - 信只用来**提出候选路由**。连上去之后照样走完整的核对：读环境描述、比对环境标识，通过才发凭据（verify.ts）。
 * - 信里的名字会原样显示给用户，但显示时它只是「对方自己说它叫什么」。
 *
 * 既然谁都能发，听的一侧就不能被发信的人拖垮，所以有两道闸：
 * - **列表有上限**（默认 128 个）。满了之后新来的不收，已经收到的照常刷新；满了会如实说（isFull）。
 * - **只有列表真的变了才通知界面**，连着来的变化合并成一次。否则有人乱发，界面一秒能被叫醒成千上万次。
 *
 * 要不要广播由服务端决定：只在用户打开了网络访问之后才启动（FR-ENV-05）。
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { TimerClearer, TimerSetter } from '@marina/client-runtime';
import { nodeCreateDgramSocket, type CreateDgramSocket, type DgramLike } from './system-adapters.ts';
import type { RouteInput } from './types.ts';

/** 服务端与服务端约定好的发现端口。 */
export const DISCOVERY_PORT = 47110;
export const BEACON_MAGIC = 'marina-env';
/** 一封信的上限。超出的不看：正常的一封不到 200 字节。 */
export const MAX_BEACON_BYTES = 1024;

export const DEFAULT_BEACON_INTERVAL_MS = 3_000;
/** 多久没再收到就当对方不在了。默认三倍间隔：丢一两封不会让它闪断。 */
export const DEFAULT_BEACON_TTL_MS = 3 * DEFAULT_BEACON_INTERVAL_MS;
/** 最多列多少个发现到的环境。一个网段里同时开着的 Ruddan 不会这么多；超出的多半是有人在乱发。 */
export const MAX_DISCOVERED_ENTRIES = 128;
/** 两次通知界面之间至少隔多久。 */
export const MIN_EMIT_INTERVAL_MS = 250;

export interface Beacon {
  magic: typeof BEACON_MAGIC;
  v: 1;
  /** 对方自报的环境标识。连上去之后要拿它核对。 */
  environmentId: string;
  /** 对方自报的名字，不可信，只用来显示。 */
  name: string;
  /** 对方远程网关的端口。 */
  port: number;
  protocol: number;
}

export type BeaconContent = Omit<Beacon, 'magic' | 'v'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function encodeBeacon(content: BeaconContent): string {
  const beacon: Beacon = { magic: BEACON_MAGIC, v: 1, ...content };
  return JSON.stringify(beacon);
}

/** 解一封信。格式、字段、长度有任何不对都当没收到，不猜。 */
export function decodeBeacon(text: string): Beacon | null {
  if (text.length === 0 || text.length > MAX_BEACON_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed['magic'] !== BEACON_MAGIC || parsed['v'] !== 1) return null;
  const { environmentId, name, port, protocol } = parsed;
  if (typeof environmentId !== 'string' || environmentId === '' || environmentId.length > 128) return null;
  if (typeof name !== 'string' || name.length > 64) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < 1) return null;
  return { magic: BEACON_MAGIC, v: 1, environmentId, name, port, protocol };
}

/**
 * 这台机器每块网卡上的广播地址。只算 IPv4、非回环、已经分配了地址的网卡。
 * 只往 255.255.255.255 发在 macOS 上常常出不了默认网卡那一块，所以每块都发一遍。
 */
export function broadcastAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  const result: string[] = [];
  for (const addresses of Object.values(interfaces)) {
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal || info.netmask === undefined) continue;
      const address = info.address.split('.').map(Number);
      const mask = info.netmask.split('.').map(Number);
      if (address.length !== 4 || mask.length !== 4) continue;
      const broadcast = address.map((octet, index) => (octet ?? 0) | (255 - (mask[index] ?? 255)));
      // /32 的点对点地址没有广播可言：算出来的「广播地址」就是它自己。
      if (mask.every((octet) => octet === 255)) continue;
      result.push(broadcast.join('.'));
    }
  }
  return [...new Set(result)];
}

// ---------- 服务端这一侧：广播 ----------

export interface BeaconBroadcaster {
  /** 开始广播。绑不上端口就 reject；绑上了之后发送失败只记在 lastError 里，不打扰任何人。 */
  start(): Promise<void>;
  stop(): void;
  lastError(): string | null;
}

export interface BroadcasterOptions {
  /** 广播到哪个端口。默认 DISCOVERY_PORT。 */
  port?: number;
  /** 几秒一封。默认 3 秒。 */
  intervalMs?: number;
  createSocket?: CreateDgramSocket;
  broadcastAddresses?: string[];
  /** 套接字绑在本机哪个地址上。默认所有网卡：广播要从每一块网卡出去。测试里传回环地址。 */
  localAddress?: string;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

/** 周期性地把一封信发往局域网的广播地址。 */
export function createBeaconBroadcaster(content: BeaconContent, options: BroadcasterOptions = {}): BeaconBroadcaster {
  const port = options.port ?? DISCOVERY_PORT;
  const intervalMs = options.intervalMs ?? DEFAULT_BEACON_INTERVAL_MS;
  const createSocket = options.createSocket ?? nodeCreateDgramSocket;
  const targets = options.broadcastAddresses ?? broadcastAddresses();
  const message = Buffer.from(encodeBeacon(content), 'utf8');
  let socket: DgramLike | null = null;
  let timer: unknown;
  let lastError: string | null = null;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const send = (): void => {
    if (socket === null) return;
    for (const target of targets.length === 0 ? ['255.255.255.255'] : targets) {
      socket.send(message, port, target, (error) => {
        // 例如没连网线、Wi-Fi 断了：下一封再试，不算故障。
        if (error !== null) lastError = `往 ${target} 广播没有发出去：${error.message}`;
      });
    }
  };

  return {
    start() {
      if (socket !== null) return Promise.resolve();
      const created = createSocket();
      socket = created;
      return new Promise<void>((resolve, reject) => {
        let bound = false;
        created.on('error', (error: Error) => {
          if (bound) {
            lastError = error.message;
            return;
          }
          socket = null;
          reject(new Error(`局域网发现没有启动：${error.message}`));
        });
        // security-allow(public-bind): 这是局域网发现**发送**用的 UDP 套接字，端口由系统分配；绑所有网卡是因为广播要从每一块网卡出去。
        // 它只发不收：不挂 message 监听、不回应任何数据包，信里也没有秘密。只在用户打开网络访问之后由调用方启动。
        created.bind(0, options.localAddress ?? '0.0.0.0', () => {
          bound = true;
          created.setBroadcast(true);
          // setTimer 是一次性的（与 client-runtime 约定的一样），所以每发一封再排下一封。
          const tick = (): void => {
            timer = undefined;
            send();
            if (socket !== null) timer = setTimer(tick, intervalMs);
          };
          tick();
          resolve();
        });
      });
    },

    stop() {
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      const current = socket;
      socket = null;
      current?.close();
    },

    lastError: () => lastError,
  };
}

// ---------- 客户端这一侧：听 ----------

export interface DiscoveredEnvironment extends BeaconContent {
  /** 发信的那个地址。拿它拼出候选路由。 */
  address: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface BeaconListener {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 实际监听的端口；给 0 时由系统分配，启动之后从这里读。 */
  port(): number | null;
  /** 此刻还在的信，新发现的在前。同一个环境又发了一遍不改变顺序。 */
  list(): DiscoveredEnvironment[];
  /** 列表真的变了（有新的、内容变了、有过期被清掉的）。只是又收到了同一封不算变；连着来的变化合并成一次。 */
  onChange(handler: (list: DiscoveredEnvironment[]) => void): () => void;
  /** 列表满了：此后新发现的环境列不进来，已经收到的照常刷新。多半是有人在乱发，可以提示用户手动输入地址。 */
  isFull(): boolean;
  lastError(): string | null;
}

export interface ListenerOptions {
  port?: number;
  /** 多久没再收到就当对方不在了。 */
  ttlMs?: number;
  /** 自己这个环境的标识。自己的信不列进来。 */
  selfId?: string | null;
  /** 最多列多少个环境。默认 MAX_DISCOVERED_ENTRIES。 */
  maxEntries?: number;
  /** 两次通知界面之间至少隔多久。默认 MIN_EMIT_INTERVAL_MS。 */
  minEmitIntervalMs?: number;
  /** 套接字绑在本机哪个地址上。默认所有网卡（只有这样才能收到广播）；测试里传回环地址。 */
  localAddress?: string;
  createSocket?: CreateDgramSocket;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

export function createBeaconListener(options: ListenerOptions = {}): BeaconListener {
  const port = options.port ?? DISCOVERY_PORT;
  const ttlMs = options.ttlMs ?? DEFAULT_BEACON_TTL_MS;
  const now = options.now ?? Date.now;
  const createSocket = options.createSocket ?? nodeCreateDgramSocket;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_DISCOVERED_ENTRIES));
  const minEmitIntervalMs = Math.max(1, Math.floor(options.minEmitIntervalMs ?? MIN_EMIT_INTERVAL_MS));
  const found = new Map<string, DiscoveredEnvironment>();
  const handlers = new Set<(list: DiscoveredEnvironment[]) => void>();
  let socket: DgramLike | null = null;
  let sweepTimer: unknown;
  let emitTimer: unknown;
  // 已经通知过一次、还有后来的变化没通知。
  let pending = false;
  let lastError: string | null = null;
  let boundPort: number | null = null;

  const snapshot = (): DiscoveredEnvironment[] => {
    const keyOf = (entry: DiscoveredEnvironment): string => `${entry.environmentId}|${entry.address}|${entry.port}`;
    // 新发现的在前。刷新不改变先后，所以列表不会每来一封就跳一次。
    return [...found.values()].sort((a, b) => b.firstSeenAt - a.firstSeenAt || (keyOf(a) < keyOf(b) ? -1 : 1));
  };

  /**
   * 列表变了才叫界面，连着来的变化合并成一次：第一下立刻通知，之后每 minEmitIntervalMs 最多一次。
   * UDP 谁都能发；每收一封就整表排序再通知一遍的话，有人乱发就能把界面拖死。
   */
  const notify = (): void => {
    if (emitTimer !== undefined) {
      pending = true;
      return;
    }
    const list = snapshot();
    for (const handler of handlers) handler(list);
    emitTimer = setTimer(() => {
      emitTimer = undefined;
      if (!pending) return;
      pending = false;
      notify();
    }, minEmitIntervalMs);
  };

  const sweep = (): void => {
    let removed = false;
    for (const [key, entry] of found) {
      if (now() - entry.lastSeenAt > ttlMs) {
        found.delete(key);
        removed = true;
      }
    }
    if (removed) notify();
  };

  const receive = (message: Buffer, remote: { address: string }): void => {
    // 先看长度再看内容：超长的数据包连解码都不做。
    if (message.length > MAX_BEACON_BYTES) return;
    const beacon = decodeBeacon(message.toString('utf8'));
    // 来源地址是「未指定」的、以及自己发回来的信不收：本机自己由回环路由负责。
    // security-allow(public-bind): 这一行是在过滤来包的来源地址，不是监听
    if (beacon === null || remote.address === '' || remote.address === '0.0.0.0') return;
    if (options.selfId !== undefined && options.selfId !== null && beacon.environmentId === options.selfId) return;
    const key = `${beacon.environmentId}|${remote.address}|${beacon.port}`;
    const at = now();
    const existing = found.get(key);
    const entry: DiscoveredEnvironment = {
      environmentId: beacon.environmentId,
      name: beacon.name,
      port: beacon.port,
      protocol: beacon.protocol,
      address: remote.address,
      firstSeenAt: existing?.firstSeenAt ?? at,
      lastSeenAt: at,
    };
    if (existing === undefined) {
      if (found.size >= maxEntries) {
        // 满了先把过期的清掉；还满就真的列不进来了。已经列着的不会被新来的挤掉。
        sweep();
        if (found.size >= maxEntries) return;
      }
      found.set(key, entry);
      notify();
      return;
    }
    found.set(key, entry);
    // 同一个环境只是又发了一遍：列表没变，不打扰任何人。名字、端口、协议版本变了才算变。
    if (existing.name !== beacon.name || existing.port !== beacon.port || existing.protocol !== beacon.protocol) notify();
  };

  return {
    start() {
      if (socket !== null) return Promise.resolve();
      const created = createSocket();
      socket = created;
      return new Promise<void>((resolve, reject) => {
        let bound = false;
        created.on('error', (error: Error) => {
          if (bound) {
            lastError = error.message;
            return;
          }
          socket = null;
          reject(new Error(`监听局域网发现失败：${error.message}`));
        });
        // security-allow(public-bind): 这是局域网发现**接收**用的 UDP 套接字。要收到发往子网广播地址的信，只能绑所有网卡——绑回环或某个单播地址收不到广播。
        // 它只收不发，不回应任何人；信里没有秘密，收到的只是「候选」，连上去照样核对环境（verify.ts）。列表有上限、只有变化才通知，乱发的人拖垮不了它。
        created.bind(port, options.localAddress ?? '0.0.0.0', () => {
          bound = true;
          // 给 0 时由系统分配，所以要从套接字上读回来。
          boundPort = created.address()?.port ?? null;
          created.on('message', receive);
          // 定时器是一次性的：每次扫完再排下一次。最后一次信之后最多等一个保留时间就清掉。
          const sweepLater = (): void => {
            sweepTimer = undefined;
            sweep();
            if (socket !== null) sweepTimer = setTimer(sweepLater, Math.max(250, Math.floor(ttlMs / 2)));
          };
          sweepLater();
          resolve();
        });
      });
    },

    async stop() {
      for (const handle of [sweepTimer, emitTimer]) {
        if (handle !== undefined) clearTimer(handle);
      }
      sweepTimer = undefined;
      emitTimer = undefined;
      // 停下来之后界面不该还留着一份旧名单，所以把清空后的列表交给它。
      const listed = found.size > 0 || pending;
      pending = false;
      const current = socket;
      socket = null;
      found.clear();
      if (listed) {
        const list: DiscoveredEnvironment[] = [];
        for (const handler of handlers) handler(list);
      }
      if (current !== null) {
        await new Promise<void>((resolve) => {
          current.close(() => resolve());
        });
      }
    },

    list: snapshot,

    port: () => boundPort,

    isFull: () => found.size >= maxEntries,

    onChange(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    lastError: () => lastError,
  };
}

/** 把发现到的一个环境变成候选路由的输入。只是候选：连上去还要核对它自报的环境标识。 */
export function routeForDiscovered(found: Pick<DiscoveredEnvironment, 'address' | 'port'>): RouteInput {
  const host = found.address.includes(':') ? `[${found.address}]` : found.address;
  return { address: `${host}:${found.port}`, kind: 'lan' };
}
