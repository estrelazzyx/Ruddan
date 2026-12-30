import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { constants } from 'node:os';
import type { ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { OpenCodeClient, type SessionInfo, type Transport } from './client.ts';
import {
  generationFromProbes,
  isNotListeningYet,
  parseServeCommand,
  parseServerInfo,
  permissionRulesFor,
  type PermissionRule,
  type ServeCommand,
  serverUrl,
  serveCommand,
} from './protocol.ts';
import { OpenCodeSession } from './session.ts';

/**
 * OpenCode 驱动（原生协议层，FR-PRV-02、13、19）：每条线程起一个自己的本地 OpenCode 服务，
 * 走它官方的 HTTP 接口，不装 SDK。始终运行用户本机安装的、未修改的官方程序，登录留在它自己的流程里。
 *
 * 服务只监听本机回环地址；密码是 Ruddan 自己生成的，只经环境变量交给这一个进程，
 * 不读、不存、不转发用户自己 OpenCode 的密码和登录态（平台红线 2、FR-PRV-16）。
 */

/**
 * 能力声明如实。
 * 运行模式声明对得上、也拦得住的三档：监督（命令和改文件都来问）、自动接受编辑、完全访问。
 * “自动”在 OpenCode 里没有对得上的档，不声明（DP-3）。
 */
export const OPENCODE_CAPABILITIES: ProviderCapabilities = {
  permissionModes: ['supervised', 'autoAcceptEdits', 'fullAccess'],
  detectsTurnEnds: true,
  structuredRequests: true,
  reportsUsage: true,
  supportsFork: false,
  supportsRollback: false,
  supportsImageInput: false,
  supportsResume: true,
  output: 'structured',
  // 真实 CLI 回环测试覆盖首次输入尚未收到 started 时追加的引导。
  supportsSteer: true,
  supportsPlan: false,
  supportsSubagents: false,
};

const STARTUP_TIMEOUT_MS = 30_000;
const SUBSCRIBE_TIMEOUT_MS = 5000;
const PROBE_INTERVAL_MS = 100;
const KILL_GRACE_MS = 2000;
const MAX_BACKOFF_MS = 5000;

export interface OpenCodeAdapterOptions {
  /**
   * input.env 是不是完整的环境变量。默认不是：沿用现有约定，它是加在服务进程环境之上的变量。
   * 接上 `apps/server/src/providers/` 的启动计划时打开它，那份计划给出的就是完整环境（按白名单）。
   */
  envIsComplete?: boolean;
  /** 传输。默认走网络；只在测试里换。 */
  transport?: Transport;
  /** 等服务开始监听的最长时间。 */
  startupTimeoutMs?: number;
  /** 挑一个空闲端口。只在测试里换。 */
  findPort?: () => Promise<number>;
  /** 生成服务密码。 */
  newPassword?: () => string;
  /** 拉起进程。只在测试里换。 */
  spawn?: (command: string[], options: { cwd: string; env: Record<string, string> }) => ChildProcess;
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

// 计时器不拦着进程退出：等的时候另有子进程的句柄撑着事件循环。
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * 起一个本地 OpenCode 服务，把它的接口和事件流接到一个会话上。
 * 启动阶段的进展只来自接口的真实应答：进程起来发 started，服务答得出 `/api/info` 才继续，会话建好了才算就绪（FR-PRV-04）。
 * 命令不对时同步抛错，线程照常进入失败状态；之后的失败都写成一条错误再补一个退出。
 */
export function startOpenCodeSession(
  input: StartSessionInput,
  emit: (event: ProviderEvent) => void,
  options: OpenCodeAdapterOptions = {},
): OpenCodeSession {
  const command = parseServeCommand(input.command);
  const running: { client: OpenCodeClient | null; stop: () => void } = { client: null, stop: () => {} };
  const clientOf = (): OpenCodeClient => {
    if (running.client === null) throw new Error('OpenCode 服务还没连上');
    return running.client;
  };
  const session = new OpenCodeSession({
    emit,
    api: {
      prompt: (sessionId, text, delivery) => clientOf().prompt(sessionId, text, delivery),
      interrupt: (sessionId) => clientOf().interrupt(sessionId),
      replyPermission: (sessionId, requestId, decision, message) =>
        clientOf().replyPermission(sessionId, requestId, decision, message),
    },
    onKill: () => running.stop(),
  });
  // 等待端口期间还没有子进程，直接结束。不能把这段时间的终止操作丢掉。
  running.stop = () => session.finish({ exitCode: 0, signal: null });
  void boot(session, command, input, options, running, emit).catch((error: unknown) => {
    // 启动流程自己出了岔子（比如挑不到端口）：也写成一条错误再补一个退出，不让线程悬着。
    session.finish({ exitCode: -1, signal: null, error: `启动 OpenCode 服务失败：${describe(error)}` });
    running.stop();
  });
  return session;
}

async function boot(
  session: OpenCodeSession,
  command: ServeCommand,
  input: StartSessionInput,
  options: OpenCodeAdapterOptions,
  running: { client: OpenCodeClient | null; stop: () => void },
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  const transport = options.transport;
  const port = await (options.findPort ?? freePort)();
  if (!session.alive) return;
  const password = (options.newPassword ?? newPassword)();
  const child = (options.spawn ?? defaultSpawn)(serveCommand(command, port), {
    cwd: input.cwd,
    env: serverEnvironment(input, options, password),
  });

  // 进程启动日志可能含有连接信息，不拼进线程记录。
  child.stderr?.resume();
  let spawnError: string | null = null;
  child.on('error', (error) => {
    spawnError = error.message;
  });
  const closed = new Promise<Exit>((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  let exited = false;
  void closed.then(() => {
    exited = true;
  });

  const controller = new AbortController();
  let stopping = false;
  let settled = false;
  /** 启动或运行中自己发现的错误；有了它，进程退出时带上这句话，而不是笼统的“退出了”。 */
  let failure: string | null = null;
  let killTimer: NodeJS.Timeout | null = null;

  /** 让服务收尾：先终止，两秒还不退就强杀。 */
  const stop = (): void => {
    if (stopping || exited) return;
    stopping = true;
    controller.abort();
    child.kill('SIGTERM');
    killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    killTimer.unref();
  };
  running.stop = stop;

  /** 进程结束了，把一切收尾。只会执行一次。 */
  const settle = (exit: Exit, error?: string): void => {
    if (settled) return;
    settled = true;
    controller.abort();
    if (killTimer !== null) clearTimeout(killTimer);
    session.finish({
      exitCode: exit.code ?? -1,
      signal: signalNumber(exit.signal),
      ...(error === undefined ? {} : { error }),
    });
  };

  void closed.then((exit) => {
    if (settled) return;
    if (spawnError !== null) {
      settle(exit, `起不了 OpenCode 进程：${spawnError}`);
      return;
    }
    if (failure !== null) {
      settle(exit, failure);
      return;
    }
    if (stopping) {
      settle(exit);
      return;
    }
    const code = exit.code ?? exit.signal ?? '未知';
    settle(exit, session.isReady
      ? `OpenCode 服务退出了（${code}）`
      : `OpenCode 服务在就绪前就退出了（${code}）`);
  });

  /** 启动失败：记住原因，让进程收尾，退出的事由上面那个处理来收。 */
  const fail = async (error: string): Promise<void> => {
    failure = error;
    stop();
    await closed;
  };

  child.once('spawn', () => { if (!stopping && !exited) emit({ type: 'started', pid: child.pid ?? null }); });

  // ---- 等服务开始监听。只认接口的真实应答；顺便认出对面是不是第一代。 ----
  const probe = new OpenCodeClient({ baseUrl: serverUrl(port), password, transport, signal: controller.signal });
  const deadline = Date.now() + (options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS);
  for (;;) {
    if (exited || stopping) return;
    let infoReply;
    try {
      infoReply = await probe.probe('/api/info');
    } catch (error) {
      if (stopping || exited) return;
      if (!isNotListeningYet(error)) {
        await fail(`连不上刚启动的 OpenCode 服务：${describe(error)}`);
        return;
      }
      infoReply = null;
    }
    if (exited || stopping) return;
    if (infoReply !== null) {
      if (infoReply.status === 401) {
        await fail('OpenCode 服务不认 Ruddan 给它的密码，这个服务不是给这条线程起的');
        return;
      }
      const health = infoReply.status === 200 && infoReply.contentType.includes('json') ? null : await probe.probe('/global/health').catch(() => null);
      if (exited || stopping) return;
      const generation = generationFromProbes(infoReply, health);
      if (generation?.generation === 'v1') {
        await fail(
          `这台机器上的 OpenCode 是第 1 代（版本 ${generation.version}）。这个驱动按 OpenCode 2 的接口写的，不支持第 1 代；` +
            'OpenCode 2 是单独的安装包（@opencode/cli），请先装好再用',
        );
        return;
      }
      if (generation?.generation === 'v2') {
        const info = parseServerInfo(infoReply.body);
        if (info && !/^v?2[.]/.test(info.version)) {
          await fail('当前驱动需要 OpenCode 2，请核对程序路径和版本');
          return;
        }
        if (info !== null) break;
      }
    }
    if (Date.now() > deadline) {
      await fail(`OpenCode 服务没有在 ${Math.round((options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS) / 1000)} 秒内开始监听`);
      return;
    }
    await sleep(PROBE_INTERVAL_MS);
  }

  // ---- 建会话，或者接上原来的那个。 ----
  const client = probe;
  let sessionId: string;
  try {
    const rules = permissionRulesFor(input.mode);
    const resume = input.resumeSessionId ?? null;
    let info = resume === null
      ? await client.createSession({ directory: input.cwd, permissions: rules })
      : await client.getSession(resume);
    if (exited || stopping) return;
    if (!info) throw new Error('找不到原会话。请确认使用了相同的 OpenCode 账号和数据目录');
    await checkLocation(info, input.cwd, resume);
    if (resume !== null && !sameRules(info.permissions, rules)) {
      // 重启切换模式时不能沿用旧会话的权限。只更新这条会话，按服务返回值重新核实。
      await client.setPermissions(resume, rules);
      info = await client.getSession(resume);
      if (!info) throw new Error('更新权限后无法读取原会话');
      await checkLocation(info, input.cwd, resume);
    }
    if (!sameRules(info.permissions, rules)) throw new Error('服务未确认当前线程的审批规则，已停止发送');
    sessionId = info.id;
  } catch (error) {
    if (!stopping && !exited) await fail(`OpenCode 会话未就绪：${describe(error)}`);
    return;
  }
  if (exited || stopping) return;
  running.client = client;

  // ---- 订阅事件流。订阅生效之后才宣布就绪，免得头几个事件发在订阅之前。 ----
  let announceOpen: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    announceOpen = () => resolve();
  });
  const pumping = pump(session, client, controller.signal, input.cwd, announceOpen, emit);
  const outcome = await Promise.race([
    opened.then(() => 'open' as const),
    pumping.then(() => 'ended' as const),
    sleep(SUBSCRIBE_TIMEOUT_MS).then(() => 'timeout' as const),
  ]);
  if (exited || stopping) return;
  if (outcome !== 'open') {
    await fail('OpenCode 没有接受事件流的订阅');
    return;
  }
  session.ready(sessionId);
  await pumping;
}

/**
 * 一直读事件流。断了就重连，并把还挂着的权限请求补报一遍。
 * 这条流按官方说法是易失的：断开那一段的输出补不回来，所以每次断开都如实说一声。
 */
async function pump(
  session: OpenCodeSession,
  client: OpenCodeClient,
  signal: AbortSignal,
  directory: string,
  announceOpen: () => void,
  emit: (event: ProviderEvent) => void,
): Promise<void> {
  let backoff = 250;
  let connected = false;
  let reported = false;
  for (;;) {
    const local = new AbortController();
    const streamSignal = AbortSignal.any([local.signal, signal]);
    try {
      for await (const event of client.events(streamSignal, () => {
        if (connected) void session.reconcile(client, directory, streamSignal);
        else announceOpen();
        connected = true;
        reported = false;
        backoff = 250;
      })) session.handle(event);
    } catch {
      // 断开的原因下面统一说。
    } finally {
      local.abort();
    }
    if (signal.aborted || !session.alive) return;
    if (connected && !reported) {
      emit({ type: 'notice', message: '与 OpenCode 暂时断开，正在重连。断线期间的输出和用量可能不完整。' });
      reported = true;
    }
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    if (signal.aborted || !session.alive) return;
  }
}

async function checkLocation(info: SessionInfo, cwd: string, expectedId: string | null) {
  if (!info.id || info.parentID !== null || (expectedId !== null && expectedId !== info.id) || !info.directory ||
    (info.directory !== cwd && await realpath(info.directory) !== await realpath(cwd))) {
    throw new Error('会话或工作目录与当前线程不一致');
  }
}

function sameRules(actual: readonly PermissionRule[] | null, expected: readonly PermissionRule[]) {
  return actual?.length === expected.length && expected.every((rule, i) =>
    actual[i]?.action === rule.action && actual[i]?.resource === rule.resource && actual[i]?.effect === rule.effect);
}

/** 服务进程的环境。去掉用户自己给第一代服务配的密码：它不该经这条线程的服务转发出去。 */
function serverEnvironment(input: StartSessionInput, options: OpenCodeAdapterOptions, password: string): Record<string, string> {
  const base = options.envIsComplete ? input.env ?? {} : { ...process.env, ...input.env };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !['OPENCODE_SERVER_PASSWORD', 'OPENCODE_SERVER_USERNAME', 'OPENCODE_PASSWORD'].includes(name)) env[name] = value;
  }
  env.OPENCODE_PASSWORD = password;
  return env;
}

function defaultSpawn(command: string[], options: { cwd: string; env: Record<string, string> }): ChildProcess {
  const child = spawn(command[0] ?? '', command.slice(1), { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
  // 服务自己的标准输出不读，但要一直排空，否则它写满了会卡住。
  child.stdout?.resume();
  return child;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port);
        else reject(new Error('拿不到空闲的端口'));
      });
    });
  });
}

function newPassword(): string {
  return randomBytes(32).toString('base64url');
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  return signal === null ? null : (constants.signals[signal] ?? null);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOpenCodeAdapter(options: OpenCodeAdapterOptions = {}): ProviderAdapter {
  return {
    id: 'opencode',
    capabilities: OPENCODE_CAPABILITIES,
    startSession: (input, emit) => startOpenCodeSession(input, emit, options),
  };
}

/** 不带任何接线选项的驱动：运行模式与续接与否都由 StartSessionInput 决定，不给就按监督、新开一个。 */
export const opencodeAdapter: ProviderAdapter = createOpenCodeAdapter();
