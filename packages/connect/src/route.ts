/**
 * 路由：一个人给、一份落盘的地址，怎么变成可以拨的 RPC 地址。
 *
 * 三条规矩，都对着需求：
 * - **地址里不放任何秘密**。令牌不进套接字地址（FR-RMT-07），配对码只放链接的片段里（FR-RMT-04）。
 *   所以带用户名密码、带查询串、带片段的地址一律不收，而不是收下来再小心。
 * - **经 TLS 配对得到的凭据不走更弱的通道**（FR-SEC-07）。服务端会拒，客户端提前就不拨。
 * - **公网上的明文不收**。令牌与消息都会在公网上裸奔；要在前面放 HTTPS 反向代理，用 wss:// 地址。
 */
import { randomUUID } from 'node:crypto';
import type { MinTransport } from '@marina/contracts';
import { isLoopbackHostname } from '@marina/remote-auth';
import type { Route, RouteCheck, RouteInput, RouteKind, RouteSecurity, SshTarget } from './types.ts';

/** 与服务端的远程网关同一个端口（apps/server/src/app.ts 的 DEFAULT_REMOTE_PORT）。 */
export const DEFAULT_REMOTE_PORT = 47101;
/** 远程网关上 WebSocket 的路径。 */
export const RPC_PATH = '/rpc';
const DEFAULT_SSH_PORT = 22;

/** 数字小的先用：局域网最近，公网最后。 */
export const DEFAULT_PRIORITY: Readonly<Record<RouteKind, number>> = {
  lan: 0,
  tailnet: 10,
  ssh: 20,
  public: 30,
};

export function defaultPriority(kind: RouteKind): number {
  return DEFAULT_PRIORITY[kind];
}

export function newRouteId(): string {
  return `r-${randomUUID().slice(0, 8)}`;
}

// ---------- 判断主机名 ----------

function ipv4Octets(host: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split('.').map(Number);
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

/**
 * 按主机名推断这是哪一类网络。只是默认值的来源，人可以用 kind 覆盖。
 * Tailscale 用 100.64.0.0/10（运营商级 NAT 段）与 *.ts.net，IPv6 用 fd7a:115c:a1e0::/48。
 */
export function classifyHost(hostname: string): Exclude<RouteKind, 'ssh'> {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = ipv4Octets(host);
  if (v4 !== null) {
    const [a = 0, b = 0] = v4;
    if (a === 127 || a === 10 || a === 0) return 'lan';
    if (a === 100 && b >= 64 && b <= 127) return 'tailnet';
    if (a === 192 && b === 168) return 'lan';
    if (a === 172 && b >= 16 && b <= 31) return 'lan';
    if (a === 169 && b === 254) return 'lan';
    return 'public';
  }
  if (host.includes(':')) {
    // IPv6：回环与唯一本地地址（fc00::/7）不过公网。
    if (host === '::1') return 'lan';
    const first = Number.parseInt(host.split(':')[0] ?? '0', 16);
    if ((first & 0xfe00) === 0xfc00) return host.startsWith('fd7a:115c:a1e0:') ? 'tailnet' : 'lan';
    return 'public';
  }
  if (host === 'localhost') return 'lan';
  if (host.endsWith('.ts.net')) return 'tailnet';
  const localSuffixes = ['.local', '.localhost', '.internal', '.lan', '.home', '.home.arpa'];
  if (!host.includes('.') || localSuffixes.some((suffix) => host.endsWith(suffix))) return 'lan';
  return 'public';
}

// ---------- SSH 目标 ----------

function validPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

/** 规整 SSH 目标；不对就返回 null。 */
export function normalizeSshTarget(target: SshTarget): SshTarget | null {
  const host = target.host?.trim() ?? '';
  if (host === '' || /[\s/@#?]/.test(host)) return null;
  const user = target.user?.trim() ?? '';
  if (user !== '' && /[\s@]/.test(user)) return null;
  if (target.port !== undefined && target.port !== null && !validPort(target.port)) return null;
  if (target.remotePort !== undefined && !validPort(target.remotePort)) return null;
  return {
    host,
    user: user === '' ? null : user,
    ...(target.port ? { port: target.port } : {}),
    ...(target.remotePort === undefined ? {} : { remotePort: target.remotePort }),
  };
}

/** 从 user@host[:port] 这种写法取出 SSH 目标。不是这种写法返回 null。 */
export function parseSshTarget(text: string): SshTarget | null {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.includes('/')) return null;
  const at = trimmed.lastIndexOf('@');
  if (at < 0) return null;
  const user = trimmed.slice(0, at);
  if (user === '') return null;
  const rest = trimmed.slice(at + 1);
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(rest);
  let host: string;
  let port: number | undefined;
  if (bracketed !== null) {
    host = bracketed[1] ?? '';
    port = bracketed[2] === undefined ? undefined : Number(bracketed[2]);
  } else {
    const parts = rest.split(':');
    host = parts[0] ?? '';
    if (parts.length === 2 && /^\d{1,5}$/.test(parts[1] ?? '')) port = Number(parts[1]);
    else if (parts.length > 1) return null;
  }
  return normalizeSshTarget({ host, user, ...(port === undefined ? {} : { port }) });
}

/** SSH 目标怎么写给人看。 */
export function describeSshTarget(target: SshTarget): string {
  const user = target.user ? `${target.user}@` : '';
  const port = target.port && target.port !== DEFAULT_SSH_PORT ? `:${target.port}` : '';
  return `${user}${target.host}${port}`;
}

// ---------- 解析人给的地址 ----------

export type ParsedRoute =
  | { ok: true; kind: RouteKind; url: string | null; ssh?: SshTarget }
  | { ok: false; message: string };

/**
 * 把人写的地址变成路由的三要素（类型、RPC 地址、SSH 目标）。认得这几种写法：
 *
 *   ws://192.168.1.8:47101/rpc        wss://marina.example.com/rpc
 *   https://marina.example.com        （换成 wss://，路径补成 /rpc）
 *   192.168.1.8   192.168.1.8:47101   mymac.local   （补成 ws://…:47101/rpc）
 *   me@192.168.1.8   ssh://me@home.example.com:2222   （SSH 路由）
 *
 * 带用户名密码、查询串或片段的直连地址不收：那是令牌与配对码最容易漏进日志的地方。
 */
export function parseRouteInput(input: RouteInput): ParsedRoute {
  if (input.target !== undefined) {
    const target = normalizeSshTarget(input.target);
    if (target === null) return { ok: false, message: 'SSH 目标不合法：要写成 user@host，端口是 1 到 65535 的整数' };
    if (input.kind !== undefined && input.kind !== 'ssh') return { ok: false, message: '给了 SSH 目标，这条路由只能是 SSH 路由' };
    return { ok: true, kind: 'ssh', url: null, ssh: target };
  }
  const text = (input.address ?? '').trim();
  if (text === '') return { ok: false, message: '缺地址' };

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return { ok: false, message: `地址解析不了：${text}` };
    }
    const scheme = url.protocol.toLowerCase();
    if (scheme === 'ssh:') {
      const target = normalizeSshTarget({
        host: url.hostname.replace(/^\[|\]$/g, ''),
        user: url.username === '' ? null : url.username,
        port: url.port === '' ? DEFAULT_SSH_PORT : Number(url.port),
      });
      if (target === null) return { ok: false, message: 'SSH 目标不合法' };
      // ssh: 不是浏览器认的那类 scheme，没有路径时 pathname 是空串而不是 /。
      if (url.password !== '' || (url.pathname !== '' && url.pathname !== '/') || url.search !== '' || url.hash !== '') {
        return { ok: false, message: 'ssh:// 地址只写 user@host[:端口]，不带别的' };
      }
      if (input.kind !== undefined && input.kind !== 'ssh') return { ok: false, message: 'ssh:// 的地址只能是 SSH 路由' };
      return { ok: true, kind: 'ssh', url: null, ssh: target };
    }
    if (input.kind === 'ssh') return { ok: false, message: 'SSH 路由请写成 user@host，不是带路径的地址' };
    if (scheme !== 'ws:' && scheme !== 'wss:' && scheme !== 'http:' && scheme !== 'https:') {
      return { ok: false, message: `不认得 ${url.protocol}// 地址：直连请用 ws://、wss://、http:// 或 https://，SSH 请写 user@host` };
    }
    const problem = urlProblem(url);
    if (problem !== null) return { ok: false, message: problem };
    if (url.pathname === '' || url.pathname === '/') url.pathname = RPC_PATH;
    url.protocol = scheme === 'ws:' || scheme === 'http:' ? 'ws:' : 'wss:';
    return { ok: true, kind: input.kind ?? classifyHost(url.hostname), url: url.toString() };
  }

  // 没有 scheme：user@host[:端口] 是 SSH；host[:端口] 是直连。
  const ssh = parseSshTarget(text);
  if (ssh !== null) {
    if (input.kind !== undefined && input.kind !== 'ssh') return { ok: false, message: 'user@host 是 SSH 路由的写法' };
    return { ok: true, kind: 'ssh', url: null, ssh };
  }
  if (input.kind === 'ssh') return { ok: false, message: 'SSH 路由请写成 user@host' };
  let url: URL;
  try {
    url = new URL(`ws://${text}`);
  } catch {
    return { ok: false, message: `地址解析不了：${text}。直连请写 host[:端口] 或 ws://…；IPv6 用方括号` };
  }
  const problem = urlProblem(url);
  if (problem !== null) return { ok: false, message: problem };
  if (url.pathname !== '/') return { ok: false, message: '带路径的地址请写全，例如 wss://example.com/marina/rpc' };
  url.pathname = RPC_PATH;
  // 只写了主机名：端口用远程网关的默认端口。
  if (url.port === '') url.port = String(DEFAULT_REMOTE_PORT);
  return { ok: true, kind: input.kind ?? classifyHost(url.hostname), url: url.toString() };
}

/** 地址里带着不该有的东西时的说明；干净就返回 null。 */
function urlProblem(url: URL): string | null {
  if (url.username !== '' || url.password !== '') return '地址里不要带用户名或密码：令牌不放进套接字地址，要走配对';
  if (url.search !== '') return '地址里不要带查询串：令牌与配对码不放进地址';
  if (url.hash !== '') return '地址里不要带 #片段：配对链接里的配对码交给 marina pair，不要存成路由';
  if (url.hostname === '') return '地址里缺主机名';
  return null;
}

/** 把解析结果变成一条路由。调用方先用 parseRouteInput 拿到 parsed。 */
export function buildRoute(environmentId: string, parsed: Extract<ParsedRoute, { ok: true }>, input: RouteInput = {}): Route {
  return {
    id: newRouteId(),
    environmentId,
    kind: parsed.kind,
    url: parsed.url,
    ...(parsed.ssh === undefined ? {} : { ssh: parsed.ssh }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    label: input.label?.trim() || null,
  };
}

/** 这条路由存下来之后还合不合法（从磁盘读回来、或者被人手改过之后要再查一遍）。 */
export function checkRoute(route: Pick<Route, 'kind' | 'url' | 'ssh'>): RouteCheck {
  if (route.kind === 'ssh') {
    if (route.ssh === undefined || normalizeSshTarget(route.ssh) === null) {
      return { ok: false, problem: 'ssh_mismatch', message: 'SSH 路由要有目标（user@host）' };
    }
    if (route.url !== null) return { ok: false, problem: 'ssh_mismatch', message: 'SSH 路由的地址由隧道决定，不手填' };
    return { ok: true };
  }
  if (route.ssh !== undefined) return { ok: false, problem: 'ssh_mismatch', message: '只有 SSH 路由带 SSH 目标' };
  if (route.url === null) return { ok: false, problem: 'bad_url', message: '直连路由要有地址' };
  let url: URL;
  try {
    url = new URL(route.url);
  } catch {
    return { ok: false, problem: 'bad_url', message: '地址解析不了' };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return { ok: false, problem: 'unsupported_scheme', message: '直连地址要用 ws:// 或 wss://' };
  if (url.username !== '' || url.password !== '') return { ok: false, problem: 'has_userinfo', message: '地址里带了用户名或密码' };
  if (url.search !== '') return { ok: false, problem: 'has_query', message: '地址里带了查询串' };
  if (url.hash !== '') return { ok: false, problem: 'has_fragment', message: '地址里带了片段' };
  if (url.pathname === '' || url.pathname === '/') return { ok: false, problem: 'bad_url', message: '地址缺路径，例如 /rpc' };
  if (route.kind === 'public' && isPlaintextOnNetwork(route)) {
    return {
      ok: false,
      problem: 'public_plaintext',
      message: '公网上的明文连接不收：令牌与消息都会裸奔。请在前面放 HTTPS 反向代理，用 wss:// 地址',
    };
  }
  return { ok: true };
}

// ---------- 保密程度 ----------

/** 内容过网络时是不是明文。SSH 隧道到本机隧道口那一段是明文，但真正过网络的一段在 SSH 里；回环是本机内部，不过网络。 */
export function isPlaintextOnNetwork(route: Pick<Route, 'kind' | 'url'>): boolean {
  if (route.kind === 'ssh') return false;
  if (route.url === null) return false;
  const scheme = /^([a-z]+):/i.exec(route.url.trim())?.[1]?.toLowerCase();
  if (scheme === 'wss') return false;
  return !isLoopbackHostname(hostnameOf(route.url));
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function securityOf(route: Pick<Route, 'kind' | 'url'>): RouteSecurity {
  if (route.kind === 'ssh') return 'ssh';
  if (/^wss:/i.test(route.url?.trim() ?? '')) return 'tls';
  return 'none';
}

/**
 * 这条路由会不会比配对时所经的通道更弱（FR-SEC-07）。判据与服务端的 transportGuard 一致：
 * 经 TLS 配对得到的会话，之后要么还是 TLS，要么是回环（SSH 隧道在服务端看来就是回环连接）。
 * 明文配对的会话不受这条限制。
 */
export function wouldDowngrade(route: Pick<Route, 'kind' | 'url'>, minTransport: MinTransport): boolean {
  if (minTransport !== 'tls') return false;
  if (route.kind === 'ssh') return false;
  return securityOf(route) !== 'tls' && !isLoopbackHostname(hostnameOf(route.url ?? ''));
}

/** 存这条路由之前给人看的提醒。空数组表示没什么要提醒的。 */
export function routeWarnings(route: Pick<Route, 'kind' | 'url'>): string[] {
  const warnings: string[] = [];
  if (!isPlaintextOnNetwork(route)) return warnings;
  const where = route.kind === 'tailnet' ? '组网' : '局域网';
  warnings.push(
    `这条${where}路由是明文的：同一网络里能截到流量的人看得到来回的内容。只在可信的网络里用；要加密请经 Tailscale（自带的通道）或 SSH 连过来。`,
  );
  if (route.kind === 'tailnet') {
    // 服务端只认套接字本身的事实：Tailscale 的地址在它看来就是没有 TLS 的非回环连接。
    warnings.push('经 HTTPS 配对过的设备走不了这条路由（服务端只看套接字有没有 TLS，不知道 Tailscale 自己加了密）。');
  }
  return warnings;
}

/** 写给人看的一行：类型与地址。地址里没有秘密，所以可以原样显示。 */
export function describeRoute(route: Pick<Route, 'kind' | 'url' | 'ssh'>): string {
  const kindLabel: Record<RouteKind, string> = { lan: '局域网', tailnet: '组网', public: '公网', ssh: 'SSH' };
  if (route.kind === 'ssh' && route.ssh !== undefined) {
    const remote = route.ssh.remotePort ?? DEFAULT_REMOTE_PORT;
    return `${kindLabel[route.kind]}：${describeSshTarget(route.ssh)} → 对方的 127.0.0.1:${remote}`;
  }
  return `${kindLabel[route.kind]}：${route.url ?? '（没有地址）'}`;
}
