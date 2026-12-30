/**
 * Tailscale 这类组网：读一份 `tailscale status --json`，把其中的节点变成候选路由（FR-RMT-03）。
 *
 * 组网的路由值得排在 SSH 前面、公网前面：它不需要在路由器上开口子，流量又在节点之间加密。
 * 这里只读状态、只提候选，不替用户登录、不改 Tailscale 的任何设置。
 *
 * 一处要知道的局限（如实写）：服务端判断「够不够安全」只看套接字本身有没有 TLS（remote-auth 的 transportGuard），
 * 它不知道 Tailscale 自己加了密。所以组网路由在服务端看来是「非回环的明文通道」：
 * 经 HTTPS 配对过的设备走不了它，明文配对的照常。routeWarnings 在存这种路由时会把这句话告诉用户。
 */
import { ConnectError, type RouteInput } from './types.ts';
import { nodeExecFile, type ExecFile } from './system-adapters.ts';
import { DEFAULT_REMOTE_PORT } from './route.ts';

export interface TailnetNode {
  id: string;
  /** 机器的主机名，不带域名。对方自报的，只用来显示。 */
  hostname: string;
  /** 组网里的完整域名，以点结尾。 */
  dnsName: string;
  ips: string[];
  online: boolean;
  os: string;
}

export interface TailnetStatus {
  /** Running、Stopped、NeedsLogin 这类。取不到是 null。 */
  backendState: string | null;
  self: TailnetNode | null;
  magicDnsSuffix: string | null;
  peers: TailnetNode[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nodeOf(value: unknown): TailnetNode | null {
  if (!isRecord(value)) return null;
  const ips = Array.isArray(value['IPs']) ? value['IPs'].filter((ip): ip is string => typeof ip === 'string') : [];
  return {
    id: typeof value['ID'] === 'string' ? value['ID'] : '',
    hostname: typeof value['HostName'] === 'string' ? value['HostName'] : '',
    dnsName: typeof value['DNSName'] === 'string' ? value['DNSName'] : '',
    ips,
    online: value['Online'] === true,
    os: typeof value['OS'] === 'string' ? value['OS'] : '',
  };
}

/** 解析 `tailscale status --json` 的输出。字段不齐的节点跳过，不猜。 */
export function parseTailscaleStatus(json: unknown): TailnetStatus {
  if (!isRecord(json)) return { backendState: null, self: null, magicDnsSuffix: null, peers: [] };
  const self = nodeOf(json['Self']);
  const peers: TailnetNode[] = [];
  const rawPeers = json['Peer'];
  if (isRecord(rawPeers)) {
    for (const raw of Object.values(rawPeers)) {
      const node = nodeOf(raw);
      if (node !== null && node.hostname !== '') peers.push(node);
    }
  } else if (Array.isArray(rawPeers)) {
    for (const raw of rawPeers) {
      const node = nodeOf(raw);
      if (node !== null && node.hostname !== '') peers.push(node);
    }
  }
  peers.sort((a, b) => a.hostname.localeCompare(b.hostname));
  return {
    backendState: typeof json['BackendState'] === 'string' ? json['BackendState'] : null,
    self: self !== null && self.hostname !== '' ? self : null,
    magicDnsSuffix: typeof json['MagicDNSSuffix'] === 'string' ? json['MagicDNSSuffix'] : null,
    peers,
  };
}

/** 跑一次 `tailscale status --json`。没装、没登录、不是 JSON 都算「用不了」，给出说得清的原因。 */
export async function readTailscaleStatus(exec: ExecFile = nodeExecFile, command = 'tailscale'): Promise<TailnetStatus> {
  const result = await exec(command, ['status', '--json']);
  if (result.code === -1) {
    throw new ConnectError('tailscale', `找不到 ${command} 命令：这台设备没有安装 Tailscale，或者它不在搜索路径里`, true);
  }
  if (result.stdout.trim() === '') {
    const reason = result.stderr.trim().split('\n')[0] ?? '';
    throw new ConnectError('tailscale', `Tailscale 没有给出状态${reason === '' ? '' : `：${reason}`}`, true);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new ConnectError('tailscale', 'Tailscale 给出的状态不是合法的 JSON', true);
  }
  const status = parseTailscaleStatus(parsed);
  if (status.backendState !== null && status.backendState !== 'Running') {
    throw new ConnectError('tailscale', `Tailscale 现在是「${status.backendState}」：请先在 Tailscale 里登录并连上`, true);
  }
  return status;
}

/** 给一个节点挑地址：优先 IPv4，其次第一个地址；都没有就用域名。 */
export function addressOfNode(node: Pick<TailnetNode, 'dnsName' | 'ips'>): string | null {
  const v4 = node.ips.find((ip) => !ip.includes(':'));
  if (v4 !== undefined) return v4;
  const first = node.ips[0];
  if (first !== undefined) return `[${first}]`;
  const dns = node.dnsName.replace(/\.$/, '');
  return dns === '' ? null : dns;
}

/**
 * 把组网里的节点变成候选路由。默认只列在线的节点（离线的那些记进 offline，供界面提示「常离线」）。
 * 路由的类型标成 tailnet，所以它的默认优先级排在 SSH 与公网前面。
 */
export function routesForTailnet(
  status: TailnetStatus,
  options: { remotePort?: number; includeOffline?: boolean } = {},
): { routes: RouteInput[]; offline: string[] } {
  const remotePort = options.remotePort ?? DEFAULT_REMOTE_PORT;
  const routes: RouteInput[] = [];
  const offline: string[] = [];
  for (const peer of status.peers) {
    if (peer.id === status.self?.id) continue;
    const address = addressOfNode(peer);
    if (address === null) continue;
    if (!peer.online) {
      if (options.includeOffline === true) routes.push({ address: `${address}:${remotePort}`, kind: 'tailnet', label: peer.hostname });
      else offline.push(peer.hostname);
      continue;
    }
    routes.push({ address: `${address}:${remotePort}`, kind: 'tailnet', label: peer.hostname });
  }
  return { routes, offline };
}
