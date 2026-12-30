import { isLocalHello, SESSION_OPEN_METHOD } from './handshake.ts';
import { websocketWire, type SocketFactory } from './websocket-wire.ts';

export interface DeviceRoute { url: string; priority: number }
export const MAX_ROUTES = 5;

export function routeAddress(input: string, primary: string): string | null {
  try {
    const address = new URL(input);
    if (!['https:', 'wss:', 'http:', 'ws:'].includes(address.protocol) ||
        address.username || address.password || /[?#]/.test(input) ||
        !['/', '/rpc'].includes(address.pathname)) return null;
    const secure = ['https:', 'wss:'].includes(address.protocol);
    if (!secure && (primary.startsWith('wss:') || !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname))) return null;
    address.protocol = secure ? 'wss:' : 'ws:';
    address.pathname = '/rpc';
    return address.href;
  } catch { return null; }
}

export function readRoutes(value: unknown, primary: string): DeviceRoute[] {
  const list: DeviceRoute[] = [];
  if (!Array.isArray(value)) return list;
  for (const item of value) {
    if (list.length >= MAX_ROUTES) break;
    if (!item || typeof item.url !== 'string' || ![0, 1, 2].includes(item.priority)) continue;
    const url = routeAddress(item.url, primary);
    if (url && url !== primary && !list.some(r => r.url === url)) list.push({ url, priority: item.priority });
  }
  return list;
}

type Candidate = ReturnType<typeof websocketWire> & { url: string; socket: WebSocket };

/** 只竞争未认证的 hello。优先组有 400ms 先发时间，慢连接不会挡住其他组。 */
export async function raceRoutes(primary: string, routes: DeviceRoute[], environmentId: string,
  signal: AbortSignal, cooling: ReadonlySet<string> = new Set(), factory: SocketFactory = url => new WebSocket(url)): Promise<Candidate> {
  signal.throwIfAborted();
  const pending = new Set<Candidate>();
  const stop = new AbortController();
  const cancel = () => stop.abort();
  signal.addEventListener('abort', cancel);
  if (signal.aborted) cancel();
  let winner: Candidate | undefined;
  const groups = [0, 1, 2, 3].map(priority => [{ url: primary, priority: 1 }, ...routes]
    .filter(r => (cooling.has(r.url) ? 3 : r.priority) === priority)).filter(group => group.length);
  async function attempt(url: string) {
    stop.signal.throwIfAborted();
    const socket = factory(url);
    const candidate = { ...websocketWire(url, () => socket), url, socket };
    pending.add(candidate);
    const close = () => candidate.wire.close();
    stop.signal.addEventListener('abort', close);
    try {
      await candidate.wire.open();
      const first = await candidate.hello;
      if (!candidate.wire.isOpen() || first.protocol !== 1 || isLocalHello(first) ||
          first.environmentId !== environmentId || !first.implemented.includes(SESSION_OPEN_METHOD)) {
        throw new Error('目标不是已配对的远程主机');
      }
      return candidate;
    } catch (error) {
      close();
      pending.delete(candidate);
      throw error;
    } finally {
      stop.signal.removeEventListener('abort', close);
    }
  }
  try {
    const attempts = groups.map(async (group, index) => {
      if (index > 0) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, index * 400);
        stop.signal.addEventListener('abort', () => { clearTimeout(timer); reject(stop.signal.reason); }, { once: true });
      });
      return Promise.any(group.map(r => attempt(r.url)));
    });
    winner = await Promise.any(attempts);
    return winner;
  } finally {
    signal.removeEventListener('abort', cancel);
    stop.abort();
    for (const item of pending) if (item !== winner) item.wire.close();
  }
}
