/**
 * SSH 隧道（FR-RMT-03 的第三种到达方式）：在本机回环上开一个端口，经 ssh 转到对方机器上的远程网关。
 *
 *      客户端 ── ws://127.0.0.1:临时端口 ──▶ ssh ══ 加密 ══▶ 对方 127.0.0.1:47101
 *
 * 隧道通了之后，它就是一条普通的路由：握手、核对环境、换票据都一样。所以 SSH 路由过网络的那一段总是加密的，
 * 而且不需要在对方的路由器上开口子，也不需要对方有公网地址。
 *
 * 几条安全上的规矩，都写进命令行参数里，不靠用户 ~/.ssh/config 里恰好没有相反的设置：
 * - **只绑回环**（127.0.0.1）：不然同一台机器上的其他用户也能用这条已经鉴权的隧道。
 * - **BatchMode**：绝不交互式地问口令。问也没人答，只会挂着一个僵尸进程。认证靠密钥或 ssh-agent。
 * - **StrictHostKeyChecking=yes**：对方的主机密钥必须已经在 known_hosts 里。Ruddan 不替用户「首次信任」——
 *   盲目接受等于把上面那条加密通道交给任何一个冒充者。所以第一次要用户自己 ssh 过去、亲眼核对指纹。
 * - **ExitOnForwardFailure=yes**：端口被占时直接失败，而不是悄悄起来一个不转发的进程。
 *
 * ssh 意外退出后按退避重连（上限 30 秒一次）；只有「要用户先做一件事」的情况才停下来报 failed：
 * 没装 ssh、主机密钥不认识。停下之后下次要用时会重新起。
 */
import { createBackoff, type Backoff, type TimerClearer, type TimerSetter } from '@marina/client-runtime';
import { DEFAULT_REMOTE_PORT, RPC_PATH } from './route.ts';
import { canConnect as canConnectPort, findFreePort, nodeSpawn, type ChildLike, type SpawnLike } from './system-adapters.ts';
import { ConnectError, type Route, type SshTarget } from './types.ts';

export type TunnelState = 'stopped' | 'starting' | 'up' | 'retrying' | 'failed';

export interface TunnelEvent {
  state: TunnelState;
  /** 为什么是这个状态；starting 与 up 是 null。 */
  detail: string | null;
  /** 第几次尝试，从 1 开始。 */
  attempt: number;
}

/** ssh 起来之后等多久算「隧道一直没通」。默认 15 秒：够慢的网络完成握手。 */
export const DEFAULT_START_TIMEOUT_MS = 15_000;
/** stderr 最多留这么多：只为失败时给出一句原因。 */
const STDERR_LIMIT = 2048;

/**
 * 隧道用的 ssh 命令。单独拿出来，方便检查参数（测试逐个核对），也方便用户照着手动排查。
 */
export function buildSshCommand(target: SshTarget, localPort: number): { command: 'ssh'; args: string[] } {
  const remotePort = target.remotePort ?? DEFAULT_REMOTE_PORT;
  const user = target.user ? `${target.user}@` : '';
  return {
    command: 'ssh',
    args: [
      '-N',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      // 只绑回环，并且固定写明两端的地址，不给配置文件改掉它的机会。
      '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
      ...(target.port ? ['-p', String(target.port)] : []),
      `${user}${target.host}`,
    ],
  };
}

export interface SshTunnelOptions {
  target: SshTarget;
  /** 本机监听的端口。省略时现找一个空闲的。 */
  localPort?: number;
  spawn?: SpawnLike;
  /** ssh 程序。默认 ssh，从搜索路径里找。 */
  command?: string;
  startTimeoutMs?: number;
  /** 探端口通不通的间隔。 */
  pollMs?: number;
  canConnect?: (port: number) => Promise<boolean>;
  findPort?: () => Promise<number>;
  backoff?: Backoff;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
}

export interface SshTunnel {
  /** 开始（或被停掉之后再开始）。已经在起或已经通了时不重复起。 */
  start(): void;
  stop(): void;
  state(): TunnelState;
  /** 最近一次事件的说明。 */
  detail(): string | null;
  attempt(): number;
  /** 隧道通了之后本机的 RPC 地址；没通是 null。 */
  url(): string | null;
  localPort(): number | null;
  onState(handler: (event: TunnelEvent) => void): () => void;
  /**
   * 等隧道通，通了解析成地址。还没开始会先开始。
   * 停掉了、或者停下来等用户处理（failed）时 reject；正在重试时继续等，直到通或停。
   */
  ready(): Promise<string>;
}

/** ssh 的 stderr 里，哪些话说明「要用户先做一件事」。 */
const NEEDS_USER: readonly { pattern: RegExp; advice: string }[] = [
  {
    pattern: /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i,
    advice: '对方的主机密钥不在这台设备的已知主机里，或者变了。Ruddan 不替你首次信任：请先自己 ssh 连一次并核对指纹，再试',
  },
  {
    pattern: /Could not resolve hostname|Name or service not known/i,
    advice: '解析不了对方的主机名：检查这条 SSH 路由的地址',
  },
  {
    pattern: /Connection refused|Connection timed out|No route to host|Network is unreachable/i,
    advice: '连不上对方的 SSH 端口：对方没开机、不在这个网络里，或者端口不对',
  },
];

/** 给人看的那一句：取最后一行非空的。ssh 把最具体的原因留在末尾（前面常是一大段关于主机密钥的说明）。 */
function lastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  return lines.at(-1) ?? '';
}

export function createSshTunnel(options: SshTunnelOptions): SshTunnel {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const spawn = options.spawn ?? nodeSpawn;
  const command = options.command ?? 'ssh';
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const pollMs = options.pollMs ?? 100;
  const canConnect = options.canConnect ?? canConnectPort;
  const findPort = options.findPort ?? findFreePort;
  const backoff = options.backoff ?? createBackoff({ baseMs: 1_000, capMs: 30_000 });

  let state: TunnelState = 'stopped';
  let detail: string | null = null;
  let attempt = 0;
  let child: ChildLike | null = null;
  let port: number | null = options.localPort ?? null;
  let timer: unknown;
  /** 每次 start、stop、重新起都加一。旧的回调拿着旧的号，发现自己过期就什么都不做。 */
  let generation = 0;
  const handlers = new Set<(event: TunnelEvent) => void>();
  const waiters = new Set<{ resolve: (url: string) => void; reject: (error: ConnectError) => void }>();

  const url = (): string | null => (state === 'up' && port !== null ? `ws://127.0.0.1:${port}${RPC_PATH}` : null);
  const event = (): TunnelEvent => ({ state, detail, attempt });

  const set = (next: TunnelState, why: string | null): void => {
    state = next;
    detail = why;
    if (next === 'up') {
      const address = url();
      for (const waiter of waiters) if (address !== null) waiter.resolve(address);
      waiters.clear();
    } else if (next === 'stopped' || next === 'failed') {
      for (const waiter of waiters) {
        waiter.reject(new ConnectError('tunnel', why ?? 'SSH 隧道停了', next === 'failed'));
      }
      waiters.clear();
    }
    for (const handler of handlers) handler(event());
  };

  const cancelTimer = (): void => {
    if (timer === undefined) return;
    clearTimer(timer);
    timer = undefined;
  };

  const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      timer = setTimer(() => {
        timer = undefined;
        resolve();
      }, ms);
    });

  const killChild = (): void => {
    const current = child;
    child = null;
    // 自己停的：这次退出不算故障。
    if (current !== null) {
      try {
        current.kill('SIGTERM');
      } catch {
        // 已经退出了。
      }
    }
  };

  const retry = (why: string): void => {
    set('retrying', why);
    timer = setTimer(() => {
      timer = undefined;
      void launch();
    }, backoff.next());
  };

  const launch = async (): Promise<void> => {
    const mine = generation;
    set('starting', null);
    if (port === null) {
      try {
        port = await findPort();
      } catch (error) {
        if (mine !== generation) return;
        set('failed', `找不到可以给 SSH 隧道用的本机端口：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    const localPort = port;
    if (mine !== generation || localPort === null) return;
    const built = buildSshCommand(options.target, localPort);
    let proc: ChildLike;
    try {
      proc = spawn(command, built.args, { stdio: 'pipeStderr' });
    } catch (error) {
      set('failed', `起不了 ${command}：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    attempt += 1;
    child = proc;
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      // 只留最后一截：失败原因通常在末尾。
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-STDERR_LIMIT);
    });
    let cameUp = false;
    proc.on('error', (error: Error) => {
      if (mine !== generation) return;
      child = null;
      cancelTimer();
      set('failed', `起不了 ${command}：${error.message}。请确认装了 OpenSSH 客户端，并且它在搜索路径里`);
    });
    proc.on('exit', (code: number | null, signal: string | null) => {
      if (mine !== generation) return;
      child = null;
      cancelTimer();
      if (signal === 'SIGTERM') return;
      const reason = lastLine(stderr);
      if (!cameUp) {
        // 这些原因重试多少次都一样：要用户先做一件事，所以停下来并说清楚做什么。看的是整段输出，不只最后一行。
        for (const item of NEEDS_USER) {
          if (stderr !== '' && item.pattern.test(stderr)) {
            set('failed', `${item.advice}（ssh 说：${reason}）`);
            return;
          }
        }
      }
      const how = code === null ? `被信号 ${signal ?? '?'} 结束` : `退出码 ${code}`;
      retry(reason === '' ? `ssh 断开了（${how}）` : `ssh 断开了（${how}）：${reason}`);
    });

    // ssh 不报告「转发已经可以用了」，只能探：本机端口有人听了，而它只会是刚起的这个 ssh。
    const deadline = now() + startTimeoutMs;
    for (;;) {
      if (mine !== generation) return;
      const open = await canConnect(localPort);
      if (mine !== generation) return;
      // 端口有人听了，而且还得是刚起的这个 ssh 在听：它要是已经退出了，听着的就不是隧道。
      if (open && child !== null) {
        cameUp = true;
        backoff.reset();
        set('up', null);
        return;
      }
      if (now() >= deadline) {
        if (mine !== generation) return;
        killChild();
        cancelTimer();
        retry(`ssh 起来了，但 ${Math.round(startTimeoutMs / 1000)} 秒内隧道没有通`);
        return;
      }
      await delay(pollMs);
    }
  };

  const tunnel: SshTunnel = {
    start() {
      if (state === 'starting' || state === 'up') return;
      cancelTimer();
      generation += 1;
      void launch();
    },

    stop() {
      generation += 1;
      cancelTimer();
      killChild();
      attempt = 0;
      set('stopped', null);
    },

    state: () => state,
    detail: () => detail,
    attempt: () => attempt,
    url,
    localPort: () => port,

    onState(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },

    ready() {
      const current = url();
      if (current !== null) return Promise.resolve(current);
      if (state === 'failed') {
        return Promise.reject(new ConnectError('tunnel', detail ?? 'SSH 隧道停下来等用户处理', true));
      }
      if (state === 'stopped') tunnel.start();
      return new Promise<string>((resolve, reject) => {
        waiters.add({ resolve, reject });
      });
    },
  };
  return tunnel;
}

// ---------- 隧道管理：一条 SSH 路由一条 ----------

export interface TunnelManagerOptions extends Omit<SshTunnelOptions, 'target' | 'localPort'> {
  /** 给某条路由指定本机端口。省略时现找空闲的。 */
  localPortFor?: (route: Route) => number | Promise<number> | undefined;
}

export interface TunnelManager {
  /**
   * 取这条路由此刻能拨的地址。隧道还没起就起；最多等 timeoutMs；通不了、或者停下来等用户处理，返回 null。
   */
  waitFor(route: Route, timeoutMs?: number): Promise<string | null>;
  /** 已经通了才有值；不等待、不启动。 */
  urlOf(route: Route): string | null;
  stop(routeId: string): void;
  stopAll(): void;
  list(): { routeId: string; state: TunnelState; detail: string | null; attempt: number }[];
  onState(handler: (routeId: string, event: TunnelEvent) => void): () => void;
}

export const DEFAULT_TUNNEL_WAIT_MS = DEFAULT_START_TIMEOUT_MS + 5_000;

/** 连接器只要给一个函数：tunnelUrl: (route) => tunnels.waitFor(route)。 */
export function createTunnelManager(options: TunnelManagerOptions = {}): TunnelManager {
  const tunnels = new Map<string, SshTunnel>();
  const handlers = new Set<(routeId: string, event: TunnelEvent) => void>();

  const tunnelFor = (route: Route): SshTunnel | null => {
    if (route.ssh === undefined) return null;
    const existing = tunnels.get(route.id);
    if (existing !== undefined) return existing;
    // 本机端口：这条路由指定了就用指定的，否则现找一个空闲的。
    const fixed = options.localPortFor?.(route);
    const { spawn, command, startTimeoutMs, pollMs, canConnect, findPort, backoff, now, setTimer, clearTimer } = options;
    const created = createSshTunnel({
      target: route.ssh,
      spawn,
      command,
      startTimeoutMs,
      pollMs,
      canConnect,
      backoff,
      now,
      setTimer,
      clearTimer,
      findPort: async () => (await fixed) ?? (await (findPort ?? findFreePort)()),
    });
    created.onState((event) => {
      for (const handler of handlers) handler(route.id, event);
    });
    tunnels.set(route.id, created);
    return created;
  };

  return {
    async waitFor(route, timeoutMs = DEFAULT_TUNNEL_WAIT_MS) {
      const tunnel = tunnelFor(route);
      if (tunnel === null) return null;
      if (tunnel.state() === 'failed') {
        // 上一次停下来等用户处理。这次重新起一遍：用户可能已经处理好了。
        tunnel.stop();
        tunnels.delete(route.id);
      }
      const current = tunnelFor(route);
      if (current === null) return null;
      let timeout: unknown;
      const timedOut = new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs);
      });
      try {
        return await Promise.race([
          current.ready().catch(() => null),
          timedOut,
        ]);
      } finally {
        clearTimeout(timeout as ReturnType<typeof setTimeout>);
      }
    },

    urlOf(route) {
      const tunnel = tunnels.get(route.id);
      return tunnel === undefined ? null : tunnel.url();
    },

    stop(routeId) {
      const tunnel = tunnels.get(routeId);
      if (tunnel === undefined) return;
      tunnel.stop();
      tunnels.delete(routeId);
    },

    stopAll() {
      for (const tunnel of tunnels.values()) tunnel.stop();
      tunnels.clear();
    },

    list: () =>
      [...tunnels.entries()].map(([routeId, tunnel]) => ({
        routeId,
        state: tunnel.state(),
        detail: tunnel.detail(),
        attempt: tunnel.attempt(),
      })),

    onState(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}
