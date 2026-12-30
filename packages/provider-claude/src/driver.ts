import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import type { PermissionMode, ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { LineSplitter } from './protocol.ts';
import { ClaudeSession } from './session.ts';

/**
 * Claude Code 驱动（原生协议层，FR-PRV-02、13）：直接对官方 `claude` 命令行的流式协议，不装 SDK。
 * 始终运行用户本机安装的、未修改的官方程序；登录留在它自己的流程里（平台红线 1、2）。
 */

export const CLAUDE_CAPABILITIES: ProviderCapabilities = {
  // “自动”模式没有核实这个命令行支持，所以不声明（DP-3）。
  permissionModes: ['supervised', 'autoAcceptEdits', 'fullAccess'],
  detectsTurnEnds: true,
  structuredRequests: true,
  reportsUsage: true,
  supportsFork: false,
  supportsRollback: false,
  supportsImageInput: true,
  supportsResume: true,
  supportsModelSelection: true,
  supportsTurnEffort: true,
  supportsPlan: true,
  output: 'structured',
};

/** 命令行的固定参数：流式输出、流式输入，并带上 init 消息。 */
const STREAM_FLAGS = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'];

/** 这些参数由驱动按线程的模式负责。配置里再出现就两边说法不一，所以直接报错。 */
const DRIVER_OWNED = new Set([
  '-p',
  '--print',
  '--output-format',
  '--input-format',
  '--permission-mode',
  '--permission-prompt-tool',
  '--resume',
  '-r',
  '--continue',
  '-c',
]);

/** 线程的运行模式对应命令行的哪个值。null 表示没有核实，回落到监督（FR-PRV-06）。 */
const MODE_FLAG: Record<PermissionMode, string | null> = {
  supervised: 'default',
  autoAcceptEdits: 'acceptEdits',
  auto: null,
  // security-allow(skip-permissions): 只是模式映射表的一项，线程显式选了完全访问才会用到；默认监督，不预填
  fullAccess: 'bypassPermissions',
};

export interface ClaudeAdapterOptions {
  /** 线程选定的运行模式。`StartSessionInput.mode` 优先，它没有时才用这个。都不给就按监督（FR-PRM-02）。 */
  permissionModeFor?: (threadId: string) => PermissionMode | null;
  /** 上一次的提供方会话标识。`StartSessionInput.resumeSessionId` 优先，它没有时才用这个。 */
  resumeTokenFor?: (threadId: string) => string | null;
  /**
   * input.env 是不是完整的环境变量。默认不是：沿用现有约定，它是加在服务进程环境之上的变量。
   * 接上 `apps/server/src/providers/` 的启动计划时打开它，那份计划给出的就是完整环境（按白名单）。
   */
  envIsComplete?: boolean;
}

function resolveMode(mode: PermissionMode | null): PermissionMode {
  const resolved = mode ?? 'supervised';
  return MODE_FLAG[resolved] === null ? 'supervised' : resolved;
}

/** 组出要启动的命令。用户的配置（模型、推理力度等）排在驱动的参数之后。 */
export function buildClaudeCommand(input: StartSessionInput, mode: PermissionMode, resumeToken: string | null): string[] {
  const [binary, ...userArgs] = input.command;
  if (binary === undefined) throw new Error('command is empty');
  const args: string[] = [];
  for (const arg of userArgs) {
    if (DRIVER_OWNED.has(arg.split('=', 1)[0]!)) throw new Error(`参数“${arg.split('=', 1)[0]}”由驱动负责，不能配置在命令里`);
    // security-allow(skip-permissions): 这是拒绝规则——跳过审批的参数一律不许写进命令，完全访问只由线程的模式决定
    if (arg === '--dangerously-skip-permissions' || arg.startsWith('--dangerously-bypass')) {
      throw new Error('命令里不能带跳过审批的参数；需要完全访问时，在线程里选这个模式');
    }
    args.push(arg);
  }

  const command = [binary, ...STREAM_FLAGS];
  if (input.supportedFlags?.includes('--include-partial-messages') && !args.includes('--include-partial-messages')) {
    command.push('--include-partial-messages');
  }
  // 完全访问时提供方不会来问，用不着提示通道；其余模式都必须有它。这个版本的命令行不认它就起不来，不悄悄降级成没人监督。
  if (mode !== 'fullAccess') command.push('--permission-prompt-tool', 'stdio');
  command.push('--permission-mode', MODE_FLAG[mode] ?? 'default', ...args);
  if (input.model) {
    if (args.some((arg) => arg === '--model' || arg.startsWith('--model='))) throw new Error('不能重复指定模型');
    if (input.model.startsWith('-')) throw new Error('模型标识不合法');
    command.push('--model', input.model);
  }
  if (resumeToken !== null) command.push('--resume', resumeToken);
  return command;
}

function envFor(input: StartSessionInput, options: ClaudeAdapterOptions): NodeJS.ProcessEnv {
  if (input.env === undefined) return process.env;
  return options.envIsComplete === true ? input.env : { ...process.env, ...input.env };
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null;
  return constants.signals[signal] ?? null;
}

/**
 * 起一个官方命令行进程，把它的输入输出接到一个会话上。
 * 启动阶段的进展只来自协议的真实信号：进程起来发 started，提供方发 init 才有会话标识（FR-PRV-04）。
 */
export function startClaudeProcess(
  input: StartSessionInput,
  emit: (event: ProviderEvent) => void,
  options: ClaudeAdapterOptions = {},
): ClaudeSession {
  const mode = resolveMode(input.mode ?? options.permissionModeFor?.(input.threadId) ?? null);
  const resumeToken = input.resumeSessionId ?? options.resumeTokenFor?.(input.threadId) ?? null;
  const [binary, ...args] = buildClaudeCommand(input, mode, resumeToken);
  if (binary === undefined) throw new Error('command is empty');

  const child = spawn(binary, args, { cwd: input.cwd, env: envFor(input, options), stdio: ['pipe', 'pipe', 'pipe'] });
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) throw new Error('提供方进程没有标准输入输出，无法使用流式协议');

  let stderrTail = '';
  stderr.setEncoding('utf8');
  // stderr 可能带着提供方自己的提示。只在进程异常退出时取末尾一小段放进错误信息。
  stderr.on('data', (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-2000);
  });
  stdin.on('error', () => {
    // 进程刚好结束时写入会报错；随后的 exited 事件才是事实来源。
  });

  let session: ClaudeSession;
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

  session = new ClaudeSession({
    mode,
    model: input.model,
    partialMessages: args.includes('--include-partial-messages'),
    emit,
    sink: {
      write: (line) => {
        stdin.write(line);
      },
    },
    onKill: terminate,
    onInterruptUnsupported: () => child.kill('SIGINT'),
  });

  const splitter = new LineSplitter(16 * 1024 * 1024);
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
    // 提供方把输出关掉了却还没退出：它不会再说话了，让进程收尾。
    if (!finished && child.exitCode === null && child.signalCode === null) terminate();
  });

  child.on('error', (error) => {
    spawnError = error.message;
  });
  // 等标准输入输出都关掉再收尾。exit 可能先于最后一段输出到达，那时收尾会漏掉最后一帧，而它多半正是 result。
  child.on('close', (code, signal) => {
    if (spawnError !== null) {
      finish(-1, null, `起不了提供方进程：${spawnError}`);
      return;
    }
    const failed = code !== null && code !== 0;
    const detail = failed && stderrTail.trim() !== '' ? `：${stderrTail.trim().slice(-400)}` : '';
    finish(code ?? -1, signalNumber(signal), failed ? `提供方进程退出了（退出码 ${code}）${detail}` : undefined);
  });

  emit({ type: 'started', pid: child.pid ?? null });
  return session;
}

/**
 * 不实现线程级 setMode。计划回合只临时收紧权限，下一次普通发送前恢复启动时的模式。
 * 提供方的会话标识经 session.ready 事件交出去，上层存起来，恢复时经 resumeSessionId 带回来。
 */
export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): ProviderAdapter {
  return {
    id: 'claude',
    capabilities: CLAUDE_CAPABILITIES,
    startSession: (input, emit) => startClaudeProcess(input, emit, options),
  };
}

/** 不带任何接线选项的驱动：一律按监督模式，不恢复旧会话。 */
export const claudeAdapter: ProviderAdapter = createClaudeAdapter();
