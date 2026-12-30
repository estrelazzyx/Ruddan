import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { ensureHostDirectories } from './paths.ts';
import { parseArgs } from 'node:util';
import { ForegroundSampler } from './foreground.ts';
import { TerminalHost } from './host.ts';
import { listenHost, type RunningHostServer } from './host-server.ts';
import { NodePtyBackend } from './pty-backend.ts';

/**
 * 终端宿主进程的入口。平时由主进程在需要时拉起（见 client.ts 的 ensureTerminalHost），也可以手动运行：
 *   node packages/terminal-host/src/host-main.ts --socket <路径> --token-file <路径> [--pid-file <路径>] [--log <路径>]
 *
 * 它比主进程活得久：没有主进程连着、也没有活着的会话时才自己退出。默认等 12 小时，给升级留足时间。
 */

const IDLE_EXIT_MS = 12 * 60 * 60 * 1000;
const EXIT_GRACE_MS = 1500;

interface Options {
  socketPath: string;
  tokenPath: string;
  pidPath: string | undefined;
  logPath: string | undefined;
  idleExitMs: number;
  version: string;
}

interface State {
  options: Options;
  log: (line: string) => void;
  server: RunningHostServer | null;
  host: TerminalHost | undefined;
  stopping: boolean;
}

async function main(): Promise<void> {
  const options = readOptions();
  ensureHostDirectories(options);
  const token = readToken(options.tokenPath);
  if (token === null) throw new Error(`找不到令牌文件：${options.tokenPath}`);

  const state: State = { options, log: createLog(options.logPath), server: null, host: undefined, stopping: false };
  state.host = new TerminalHost({
    backend: new NodePtyBackend(),
    sampler: new ForegroundSampler(),
    token,
    version: options.version,
    onShutdown: () => void shutdown(state, 'shutdown-request'),
  });
  state.server = await listenHost({ socketPath: options.socketPath, host: state.host });
  if (options.pidPath !== undefined) writeFileSync(options.pidPath, `${process.pid}\n`, { mode: 0o600 });
  state.log(`listening socket=${options.socketPath} pid=${process.pid} version=${options.version}`);

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdown(state, signal));
  }

  let idleSince = Date.now();
  const idleTimer = setInterval(() => {
    const host = state.host;
    if (host === undefined || host.connectionCount() > 0 || host.liveSessionCount() > 0) {
      idleSince = Date.now();
      return;
    }
    if (Date.now() - idleSince >= options.idleExitMs) void shutdown(state, 'idle');
  }, Math.max(25, Math.min(60_000, options.idleExitMs)));
  idleTimer.unref();
}

/** 结束所有会话，摘掉套接字，退出。只会执行一次。 */
async function shutdown(state: State, reason: string): Promise<void> {
  if (state.stopping) return;
  state.stopping = true;
  const host = state.host;
  state.log(`exit reason=${reason} sessions=${host?.liveSessionCount() ?? 0}`);
  host?.killAll();
  // 给会话一点时间自己退出，好让它们的 exit 送到还在连着的主进程；等不到也不强留。
  const deadline = Date.now() + EXIT_GRACE_MS;
  while (host !== undefined && host.liveSessionCount() > 0 && Date.now() < deadline) await sleep(25);
  await state.server?.close();
  const pidPath = state.options.pidPath;
  if (pidPath !== undefined) rmSync(pidPath, { force: true });
  process.exit(0);
}

function readOptions(): Options {
  const { values } = parseArgs({
    options: {
      socket: { type: 'string' },
      'token-file': { type: 'string' },
      'pid-file': { type: 'string' },
      log: { type: 'string' },
      'idle-exit-ms': { type: 'string' },
      version: { type: 'string' },
    },
  });
  const idle = Number(values['idle-exit-ms'] ?? IDLE_EXIT_MS);
  return {
    socketPath: required(values.socket, '--socket'),
    tokenPath: required(values['token-file'], '--token-file'),
    pidPath: values['pid-file'],
    logPath: values.log,
    idleExitMs: Number.isInteger(idle) && idle >= 0 ? idle : IDLE_EXIT_MS,
    version: values.version ?? '0.0.0',
  };
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new Error(`缺少参数 ${name}`);
  return value;
}

function readToken(path: string): string | null {
  if (!existsSync(path)) return null;
  const token = readFileSync(path, 'utf8').trim();
  if (token === '') return null;
  chmodSync(path, 0o600);
  return token;
}

/** 宿主只记几行启动和退出。会话的内容一律不写日志。 */
function createLog(path: string | undefined): (line: string) => void {
  if (path === undefined) return () => {};
  return (line) => {
    try {
      appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // 日志写不进去不该让宿主停下来。
    }
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
