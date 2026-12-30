/**
 * 命令行怎么和服务端说话（DP-1：界面、命令行、脚本共用同一组方法）。
 *
 * - **本机**：一次性的 POST /api/rpc。只在回环监听上有，每次调用各算一条本机连接，用完即弃。
 *   短命令用它最划算，不用为列一下线程起一条长连接。
 * - **远程**：一条 WebSocket，走完整的握手——先核对对方是不是预期的环境，再发凭据（@marina/connect 的连接器）。
 *   用完就关。写操作断线时不会重发（FR-RMT-16），所以结果是「未知」而不是悄悄又做一遍。
 *
 * 对 @marina/connect 的引用集中在 connect.ts 一处。
 */
import { PortError, createBackoff } from '@marina/client-runtime';
import { ConnectError, createConnector, parseRouteInput, probeEnvironment, type Route, type Verification } from './connect.ts';
import { CliError } from './errors.ts';
import type { ClientState } from './state.ts';
import type { Target } from './target.ts';

export interface Caller {
  /** 连到了谁、经哪条路由；本机回环调用没有路由。 */
  readonly info: { environmentId: string | null; name: string | null; route: string | null; scopes: readonly string[] };
  call(method: string, params?: unknown, kind?: 'read' | 'write'): Promise<unknown>;
  close(): Promise<void>;
}

export interface OpenOptions {
  /** 远程连接等连上的上限。默认 15 秒。 */
  timeoutMs?: number;
}

/** 这些状态重试没有用：连接器已经把原因放在 lastFailure 里了。 */
const TERMINAL: ReadonlySet<string> = new Set(['needs_pairing', 'wrong_environment', 'protocol_mismatch', 'unroutable']);

const notRunning = (baseUrl: string): CliError =>
  new CliError('not_running', `本机没有运行 Ruddan 服务端（${baseUrl}）`, {
    hint: '启动它：ruddan serve（或装好之后的 ruddan start）。要连别的环境：ruddan --env <名字> …；先看看有哪些：ruddan env list',
  });

/** 把调用里出的错换成给人看的。message 里本来就不含秘密（服务端的 RpcError 与 ConnectError 都这么约定）。 */
export function callError(error: unknown, method: string): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof ConnectError) {
    return new CliError(error.code, error.message, {
      hint: error.permanent
        ? '重试没有用：先按上面说的处理'
        : '多半是暂时的：对方可能没开机、在睡觉，或者不在这个网络里。稍后再试',
    });
  }
  if (error instanceof PortError) {
    if (error.code === 'remote') return new CliError(error.remoteCode ?? 'unknown', `${method}：${error.message}`);
    if (error.code === 'outcome_unknown') {
      return new CliError('outcome_unknown', `${method}：连接在收到结果之前断了，这次写操作有没有生效不知道`, {
        hint: '命令行不会自动重发写操作。先看一眼现状（例如 ruddan inbox list），再决定要不要再来一次',
      });
    }
    if (error.code === 'protocol') return new CliError('protocol', `${method}：${error.message}`);
    return new CliError('unreachable', `${method} 没有完成：${error.message}`);
  }
  return new CliError('unknown', error instanceof Error ? error.message : String(error));
}

function unknownWrite(method: string): CliError {
  return new CliError('outcome_unknown', method + ' 没有收到完整回执，暂时无法确认写入结果', {
    hint: '未自动重发。请先在同一环境核对当前状态，再决定是否重试',
  });
}

async function httpCall(baseUrl: string, method: string, params: unknown, write: boolean, timeoutMs: number): Promise<unknown> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(new URL('/api/rpc', baseUrl), {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    // 连回环上的一个端口被拒绝，就是这个端口上没有服务端。Node 把具体原因放在 cause 里（有时是一组）。
    const cause = (error as { cause?: { code?: unknown; errors?: { code?: unknown }[] } }).cause;
    const refused =
      cause?.code === 'ECONNREFUSED' ||
      (Array.isArray(cause?.errors) && cause.errors.length > 0 && cause.errors.every((item) => item.code === 'ECONNREFUSED')) ||
      (cause instanceof Error && cause.message === 'bad port');
    if (refused) throw notRunning(baseUrl);
    // 服务可能已经提交过请求，仅凭 fetch 失败无法判定服务没有启动。
    if (write) throw unknownWrite(method);
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new CliError('timeout', `本机服务端（${baseUrl}）${Math.round(timeoutMs / 1_000)} 秒内没有回应`, {
        hint: '它可能正忙，或者卡住了。稍后再试；一直这样就运行 ruddan doctor',
      });
    }
    throw new CliError('unreachable', `联系不上本机服务端（${baseUrl}）：${error instanceof Error ? error.message : String(error)}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    if (write) throw unknownWrite(method);
    throw new CliError('not_marina', `${baseUrl} 上回答的不是 Ruddan 的服务端（HTTP ${response.status}）`, {
      hint: '确认端口：默认 47100，也就是界面用的那个地址',
    });
  }
  if (typeof body !== 'object' || body === null || !('result' in body || 'error' in body)) {
    if (write) throw unknownWrite(method);
    throw new CliError('protocol', '服务端的回答不符合约定');
  }
  const reply = body as { result?: unknown; error?: { code?: unknown; message?: unknown } };
  if (reply.error !== undefined) {
    const detail = reply.error;
    if (write && (typeof detail?.code !== 'string' || 'result' in body)) throw unknownWrite(method);
    throw new CliError(
      typeof detail?.code === 'string' ? detail.code : 'unknown',
      typeof detail?.message === 'string' ? detail.message : '服务端返回了错误',
    );
  }
  return reply.result;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Connector = ReturnType<typeof createConnector>;

/** 远程：等连接器连上，或者等到一个说得清的结局。 */
async function awaitConnector(connector: Connector, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = connector.state();
    if (state === 'online') return;
    if (TERMINAL.has(state)) {
      const failure = connector.info().lastFailure;
      throw failure ?? new ConnectError('unreachable', `没能连上（${state}）`);
    }
    if (Date.now() >= deadline) {
      const attempts = connector.info().attempts.map((attempt) => `${attempt.route}：${attempt.message}`).join('；');
      throw new ConnectError('unreachable', attempts === '' ? '没能连上' : `没能连上。${attempts}`);
    }
    await sleep(20);
  }
}

export function describeRoute(route: Route | null): string {
  if (route === null) return '';
  if (route.kind === 'ssh') {
    return route.ssh === undefined ? 'SSH' : `SSH：${route.ssh.user ? `${route.ssh.user}@` : ''}${route.ssh.host}`;
  }
  return route.url ?? '';
}

/**
 * 读环境描述而不发任何凭据（给 env probe，以及连一个地址之前弄清它是谁）。
 * 对方不是 Ruddan、连不上、版本对不上时抛错；是不是预期的环境由调用方看 descriptor.ok。
 */
export async function describeAddress(address: string): Promise<{ address: string; kind: Route['kind']; descriptor: Verification }> {
  const parsed = parseRouteInput({ address });
  if (!parsed.ok) throw new CliError('invalid_route', parsed.message, { hint: '地址怎么写见 ruddan env probe --help' });
  if (parsed.url === null) {
    throw new CliError('invalid_route', 'SSH 地址要等隧道起来才知道本机端口，探测不了。请先登记成路由：ruddan env add <user@host>');
  }
  const result = await probeEnvironment(parsed.url, { openTimeoutMs: 5_000, timeoutMs: 5_000 }).catch((error: unknown) => {
    throw callError(error, 'env.describe');
  });
  return { address: parsed.url, kind: parsed.kind, descriptor: result.descriptor };
}

/**
 * 建立这次调用用的入口。用完要 close()。
 * 写操作请把 kind 写成 write：断线时它不会悄悄重发。
 */
export async function openCaller(target: Target, state: ClientState, options: OpenOptions = {}): Promise<Caller> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (target.kind === 'local') {
    if (target.unavailable) {
      const stopped = target.unavailable === 'stopped';
      throw new CliError('not_running', stopped ? '此安装的本机服务尚未运行' : '无法确认此安装的本机服务地址', {
        hint: (stopped ? '执行 ruddan start 启动' : '执行 ruddan status 核对进程和端口') +
          '。要连接已配对的环境，请用 ruddan --env <名字> …',
      });
    }
    const baseUrl = target.baseUrl;
    return {
      info: { environmentId: null, name: null, route: null, scopes: [] },
      call: (method, params, kind) =>
        httpCall(baseUrl, method, params, kind === 'write', 30_000).catch((error: unknown) => {
          throw callError(error, method);
        }),
      close: async () => {},
    };
  }

  // 远程。先弄清拨哪几条路由、凭据是谁的。
  let environmentId: string;
  let routes: readonly Route[];
  let name: string | null;
  if (target.kind === 'address') {
    // 连之前先读环境描述：要知道这台设备为哪个环境配过对，才找得到凭据。这一步不发任何秘密。
    const probed = await describeAddress(target.address);
    if (!probed.descriptor.ok) {
      const problem = probed.descriptor;
      throw new ConnectError(problem.problem === 'malformed' ? 'bad_descriptor' : 'wrong_environment', `${problem.message}。${problem.fix}`, true);
    }
    environmentId = probed.descriptor.descriptor.environmentId;
    name = probed.descriptor.descriptor.name;
    routes = [{ id: 'adhoc', environmentId, kind: probed.kind, url: probed.address, label: null }];
  } else {
    environmentId = target.entry.id;
    routes = target.entry.routes;
    name = target.entry.name;
  }
  const credential = state.credentials.get(environmentId);
  if (credential === null) {
    const address = target.kind === 'address' ? target.address : describeRoute(routes[0] ?? null);
    throw new CliError('not_paired', `这台设备还没有和环境「${name ?? environmentId}」配对`, {
      hint: `先配对：ruddan pair redeem <配对码> --url ${address === '' ? '<这个环境的地址>' : address}`,
    });
  }

  const connector = createConnector({
    environmentId,
    routes: () => routes,
    credential: () => credential,
    backoff: createBackoff({ baseMs: 200, capMs: 800 }),
    openTimeoutMs: Math.min(5_000, timeoutMs),
    helloTimeoutMs: 5_000,
  });
  try {
    await awaitConnector(connector, timeoutMs);
  } finally {
    if (connector.state() !== 'online') connector.close();
  }
  const route = connector.info().route;
  return {
    info: { environmentId, name, route: describeRoute(route), scopes: connector.info().scopes },
    call: (method, params, kind = 'read') =>
      connector.connection.call(method, params, kind).catch((error: unknown) => {
        throw callError(error, method);
      }),
    close: async () => {
      connector.close();
    },
  };
}
