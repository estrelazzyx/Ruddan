/**
 * 系统这一侧的默认实现：开 UDP 套接字、起子进程、找空闲端口、探端口通不通。
 *
 * 每一样都先在这里定义一个很小的结构接口，再给出 Node 的默认实现。发现、Tailscale、SSH 隧道只认接口，
 * 所以测试里可以换成假的：不发真实的广播、不起真实的 ssh，也能把逻辑走完。
 * 真实的这一侧另有测试：回环上的 UDP、一个冒充 ssh 的脚本、回环上的端口。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createSocket as createDgramSocket, type Socket as DgramSocket } from 'node:dgram';
import { createConnection, createServer } from 'node:net';

// ---------- 子进程 ----------

export interface ChildLike {
  readonly pid: number | undefined;
  /** 只有 spawn 时要了 stderr 才有。 */
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface SpawnOptions {
  /**
   * ignore：不要任何输出。pipeStderr：只接 stderr，并且由调用方限量保存。
   * ssh 的输出里可能有主机名与路径，所以它不进 Ruddan 的日志；要它只是为了在失败时给用户一句说得清的原因。
   */
  stdio?: 'ignore' | 'pipeStderr';
}

export type SpawnLike = (command: string, args: readonly string[], options?: SpawnOptions) => ChildLike;

/**
 * 起一个长期运行的子进程（SSH 隧道用）。它继承本机的环境：ssh 要靠 SSH_AUTH_SOCK 找到 ssh-agent，
 * 靠 HOME 找 known_hosts 与配置。不经过 shell，所以参数里不需要转义。
 */
export const nodeSpawn: SpawnLike = (command, args, options) =>
  spawn(command, [...args], {
    stdio: options?.stdio === 'pipeStderr' ? ['ignore', 'ignore', 'pipe'] : 'ignore',
  }) as unknown as ChildLike;

export interface ExecResult {
  /** 0 是正常退出；-1 表示命令根本没跑起来（没装、没权限）。 */
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecFile = (file: string, args: readonly string[]) => Promise<ExecResult>;

/** 查询类命令只需要这几样环境变量：定位可执行文件与用户目录。服务进程自己的其余环境（可能带着密钥）不传下去。 */
const QUERY_ENV: Readonly<Record<string, string>> = Object.fromEntries(
  ['PATH', 'HOME', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'USER', 'LOGNAME']
    .map((name) => [name, process.env[name] ?? ''])
    .filter(([, value]) => value !== ''),
);

/** 起一个命令、等它退出，读它的输出。不抛错：跑不起来也算一种结果。 */
export const nodeExecFile: ExecFile = (file, args) =>
  new Promise((resolve) => {
    execFile(file, [...args], { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, env: QUERY_ENV }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1;
      resolve({
        code,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : (error?.message ?? ''),
      });
    });
  });

// ---------- UDP ----------

/** 发现用的 UDP 套接字只要这几样。 */
export interface DgramLike {
  bind(port: number, address: string, callback?: () => void): unknown;
  setBroadcast(flag: boolean): unknown;
  on(event: 'message', listener: (message: Buffer, remote: { address: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  send(message: Buffer, port: number, address: string, callback?: (error: Error | null) => void): unknown;
  close(callback?: () => void): unknown;
  /** 实际绑定的端口；没绑或绑不上是 null。 */
  address(): { port: number } | null;
}

export type CreateDgramSocket = () => DgramLike;

/** 允许地址复用：同一台机器上开着服务端又开着客户端时，两边都想监听发现的端口。 */
export const nodeCreateDgramSocket: CreateDgramSocket = () =>
  createDgramSocket({ type: 'udp4', reuseAddr: true }) as unknown as DgramLike;

// ---------- TCP 端口 ----------

/** 在回环上找一个此刻空闲的端口。拿到它到 ssh 真正监听之间有一小段空当；端口被抢时 ssh 会因为 ExitOnForwardFailure 退出，按退避重试。 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => {
        if (port === 0) reject(new Error('没有拿到空闲端口'));
        else resolve(port);
      });
    });
  });
}

/** 回环上的这个端口现在有没有人在听。拒绝与超时都算没有。 */
export function canConnect(port: number, host = '127.0.0.1', timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** 原生的类型只给需要直接用到它们的调用方。 */
export type { ChildProcess, DgramSocket };
