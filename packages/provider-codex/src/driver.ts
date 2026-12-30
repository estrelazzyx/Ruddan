import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import type { PermissionMode, ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { LineSplitter } from './protocol.ts';
import { CodexSession } from './session.ts';
import { forkForRollback } from './rollback.ts';
import type { Policy } from './protocol.ts';

/**
 * Codex 驱动（原生协议层，FR-PRV-02、13）：直接讲官方 `codex app-server` 的本地协议，不装 SDK。
 * 始终运行用户本机安装的、未修改的官方程序；登录留在它自己的流程里（平台红线 1、2）。
 */

/**
 * 能力声明如实。
 * 运行模式只声明对得上的三档：监督（每一步都来问）、自动（由 codex 自己判断什么时候问）、完全访问。
 * “自动接受编辑”在 codex 里没有对得上的组合（它的沙箱一放开，命令也不再逐条问），所以不声明。
 */
export const CODEX_CAPABILITIES: ProviderCapabilities = {
  permissionModes: ['supervised', 'auto', 'fullAccess'],
  detectsTurnEnds: true,
  structuredRequests: true,
  reportsUsage: true,
  supportsFork: false,
  supportsRollback: true,
  supportsImageInput: true,
  supportsTurnModel: true,
  supportsTurnEffort: true,
  supportsResume: true,
  supportsModelSelection: true,
  output: 'structured',
  supportsSteer: false,
  supportsQueue: true,
  supportsPlan: true,
  planInFullAccess: true,
  reportsPlanBody: true,
  supportsSubagents: true,
};

/** 握手时告诉 codex 对面是谁。 */
export const CODEX_CLIENT = { name: 'marina', version: '0.1.0' } as const;

/**
 * 线程的运行模式对应 codex 的哪一套策略。null 表示没有对得上的组合。
 * 近似，待用真实提供方录制确认：组合是照 codex 文档里 approvalPolicy 与 sandbox 的含义对出来的，没有在真实的 codex 上跑过。
 */
const MODE_POLICY: Record<PermissionMode, Policy | null> = {
  // untrusted：除了少数已知安全的操作，每一步都来问。
  supervised: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  // on-request：由 codex 自己判断什么时候来问。
  auto: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  autoAcceptEdits: null,
  // security-allow(skip-permissions): 只是模式映射表的一项；线程显式选了完全访问才会用到，默认监督，不预填
  fullAccess: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

/** 握手还没完成、线程还没建好时调用。 */
const STARTING: Policy = MODE_POLICY.supervised as Policy;

/** 线程的模式对应的策略。选了 codex 对不上的档，回落到最严的监督（FR-PRV-06）。 */
export function policyFor(mode: PermissionMode | null | undefined): Policy {
  return (mode === undefined || mode === null ? null : MODE_POLICY[mode]) ?? STARTING;
}

/**
 * 这些参数由驱动按线程的模式负责（策略走 thread/start 的参数）。配置里再出现就两边说法不一，所以直接报错。
 * 近似：按 codex 命令行的习惯写法拦，没有在真实的 codex 上逐个试过哪些会被 app-server 接受。
 */
// security-allow(skip-permissions): 这是拒绝规则的清单——列出来的参数一旦出现在命令里就直接报错，不会拼进启动命令
const DRIVER_OWNED_SWITCHES = new Set(['--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--yolo']);
const DRIVER_OWNED_VALUE_FLAGS = new Set(['--ask-for-approval', '-a', '--sandbox', '-s']);
const DRIVER_OWNED_KEYS = new Set(['approval_policy', 'sandbox_mode']);

/**
 * 核对要启动的命令：二进制、app-server、用户的配置（模型、档案等）。驱动不替用户补子命令——各家的安装方式不一样，命令由注册表给全。
 * 策略走 thread/start 的参数，所以命令里不许再写一份，也不许写跳过审批的参数。
 */
export function buildCodexCommand(command: readonly string[]): string[] {
  const [binary, ...args] = command;
  if (binary === undefined) throw new Error('command is empty');
  if (!args.some((arg) => arg === 'app-server')) {
    throw new Error(
      args.length === 0 ? '命令要写成“codex app-server …”，现在只有程序名' : `命令要写成“codex app-server …”，现在第一个参数是“${args[0]}”`,
    );
  }
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    // security-allow(skip-permissions): 这是拒绝规则——跳过审批的参数一律不许写进命令，完全访问只由线程的模式决定
    if (DRIVER_OWNED_SWITCHES.has(arg)) {
      throw new Error(`参数“${arg}”会跳过审批，不能写在命令里；需要完全访问时，在线程里选这个模式`);
    }
    if (DRIVER_OWNED_VALUE_FLAGS.has(arg)) {
      throw new Error(`参数“${arg}”由驱动按线程的模式负责，不能配置在命令里`);
    }
    const inline = arg.startsWith('--config=') ? arg.slice('--config='.length) : null;
    if (inline !== null && DRIVER_OWNED_KEYS.has(configKeyOf(inline))) {
      throw new Error(`配置项“${configKeyOf(inline)}”由驱动按线程的模式负责，不能配置在命令里`);
    }
    if (arg === '-c' || arg === '--config') {
      const value = args[index + 1];
      if (value !== undefined && DRIVER_OWNED_KEYS.has(configKeyOf(value))) {
        throw new Error(`配置项“${configKeyOf(value)}”由驱动按线程的模式负责，不能配置在命令里`);
      }
      if (value !== undefined) {
        kept.push(arg, value);
        index += 1;
      }
      continue;
    }
    kept.push(arg);
  }
  return [binary, ...kept];
}

const configKeyOf = (value: string): string => value.split('=', 1)[0]?.trim() ?? '';

export interface CodexAdapterOptions {
  /** 客户端自我介绍；测试时可以换掉。 */
  client?: { name: string; version: string };
  /**
   * 线程选定的运行模式。契约 v1 之后模式随 StartSessionInput 一起给，这个选项留作兜底。
   * 不给或返回 null 时按监督（FR-PRM-02）。
   */
  permissionModeFor?: (threadId: string) => PermissionMode | null;
  /**
   * input.env 是不是完整的环境变量。默认不是：沿用现有约定，它是加在服务进程环境之上的变量。
   * 接上 `apps/server/src/providers/` 的启动计划时打开它，那份计划给出的就是完整环境（按白名单）。
   */
  envIsComplete?: boolean;
}

function envFor(input: StartSessionInput, options: CodexAdapterOptions): NodeJS.ProcessEnv {
  if (input.env === undefined) return process.env;
  return options.envIsComplete === true ? input.env : { ...process.env, ...input.env };
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null;
  return constants.signals[signal] ?? null;
}

/**
 * 起一个官方 codex 进程，把它的输入输出接到一个会话上。
 * 启动阶段的进展只来自协议的真实信号：进程起来发 started，codex 给了线程标识才算就绪（FR-PRV-04）。
 */
export function startCodexProcess(input: StartSessionInput, emit: (event: ProviderEvent) => void, options: CodexAdapterOptions = {}): CodexSession {
  const command = buildCodexCommand(input.command);
  const mode = input.mode ?? options.permissionModeFor?.(input.threadId) ?? null;

  const child = spawn(command[0] ?? '', command.slice(1), { cwd: input.cwd, env: envFor(input, options), stdio: ['pipe', 'pipe', 'pipe'] });
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) throw new Error('codex 进程没有标准输入输出，无法使用 app-server 协议');

  let stderrTail = '';
  stderr.setEncoding('utf8');
  // stderr 是 codex 自己的日志。只在进程异常退出时取末尾一小段放进错误信息。
  stderr.on('data', (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-2000);
  });
  stdin.on('error', () => {
    // 进程刚好结束时写入会报错；随后的 exited 事件才是事实来源。
  });

  let session: CodexSession;
  let finished = false;
  let killTimer: NodeJS.Timeout | null = null;
  let spawnError: string | null = null;
  const finish = (exitCode: number, signal: number | null, error?: string): void => {
    if (finished) return;
    finished = true;
    if (killTimer !== null) clearTimeout(killTimer);
    session.finish({ exitCode, signal, error });
  };
  /** 让进程收尾：先关标准输入，再发终止信号，两秒还不退就强杀。 */
  const terminate = (): void => {
    stdin.end();
    child.kill('SIGTERM');
    if (killTimer === null) {
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      killTimer.unref();
    }
  };

  session = new CodexSession({
    emit,
    sink: {
      write: (line) => {
        stdin.write(line);
      },
    },
    cwd: input.cwd,
    client: options.client ?? CODEX_CLIENT,
    policy: policyFor(mode),
    model: input.model ?? null,
    resumeSessionId: input.resumeSessionId ?? null,
    requiredTurnId: input.requiredTurnId,
    requireResume: input.requireResume,
    onGiveUp: terminate,
    onKill: terminate,
  });

  const splitter = new LineSplitter(32 * 1024 * 1024);
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    let lines: string[];
    try {
      lines = splitter.push(chunk);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      finish(-1, null, message);
      child.kill('SIGKILL');
      return;
    }
    for (const line of lines) session.handleLine(line);
  });
  stdout.on('end', () => {
    const rest = splitter.flush();
    if (rest !== null) session.handleLine(rest);
    // codex 把输出关掉了却还没退出：它不会再说话了，让进程收尾。
    if (!finished && child.exitCode === null && child.signalCode === null) terminate();
  });

  child.on('error', (error) => {
    spawnError = error.message;
  });
  // 等标准输入输出都关掉再收尾：exit 可能先于最后一段输出到达。
  child.on('close', (code, signal) => {
    if (spawnError !== null) {
      finish(-1, null, `起不了 codex 进程：${spawnError}`);
      return;
    }
    // 没握上手就退了（比如这个程序其实不是 app-server）：把原因写出来，不让线程只是悄悄回到空闲。
    const notReady = !session.isReady;
    const failed = (code !== null && code !== 0) || notReady;
    const detail = failed && stderrTail.trim() !== '' ? `：${stderrTail.trim().slice(-400)}` : '';
    const reason = notReady
      ? `codex 在完成握手、建好线程之前就退出了（退出码 ${code}）`
      : `codex 进程退出了（退出码 ${code}）`;
    finish(code ?? -1, signalNumber(signal), failed ? `${reason}${detail}` : undefined);
  });

  emit({ type: 'started', pid: child.pid ?? null });
  session.start();
  return session;
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): ProviderAdapter {
  return {
    id: 'codex',
    capabilities: CODEX_CAPABILITIES,
    forkForRollback: input => forkForRollback(input, buildCodexCommand(input.command), envFor(input, options),
      options.client ?? CODEX_CLIENT, policyFor(input.mode ?? options.permissionModeFor?.(input.threadId))),
    startSession: (input, emit) => startCodexProcess(input, emit, options),
  };
}

/** 不带任何接线选项的驱动：一律按监督模式，续接与否由 StartSessionInput 决定。 */
export const codexAdapter: ProviderAdapter = createCodexAdapter();
