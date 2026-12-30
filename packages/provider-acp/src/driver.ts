import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import type { ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { LineSplitter } from './protocol.ts';
import { AcpSession } from './session.ts';

/**
 * Agent Client Protocol 通用驱动（FR-PRV-02、13）：任何会说 ACP 的智能体都走它。
 * 智能体是服务端、Ruddan 是客户端，一条消息一行 JSON-RPC 2.0，走标准输入输出。
 * 始终运行用户本机安装的、未修改的官方程序；登录留在它自己的流程里（平台红线 1、2）。
 */

/**
 * 能力声明如实：ACP 的智能体本来就会来征求批准，Ruddan 这一侧可以按“监督”或“自动接受编辑”裁决；
 * “自动”与“完全访问”要求提供方自己不再来问，ACP 驱动做不到，所以不声明（DP-3）。
 * 用量、续接都要看具体智能体给不给；驱动会转发，给不出就不报。
 */
export const ACP_CAPABILITIES: ProviderCapabilities = {
  permissionModes: ['supervised', 'autoAcceptEdits'],
  detectsTurnEnds: true,
  structuredRequests: true,
  reportsUsage: true,
  supportsFork: false,
  supportsRollback: false,
  supportsImageInput: false,
  supportsResume: true,
  output: 'structured',
  supportsSteer: false,
  supportsQueue: true,
  supportsPlan: false,
  supportsSubagents: false,
};

/** 握手时告诉智能体对面是谁。 */
export const ACP_CLIENT = { name: 'marina', version: '0.1.0' } as const;

export interface AcpAdapterOptions {
  /** 客户端自我介绍；测试时可以换掉。 */
  client?: { name: string; version: string };
  /**
   * input.env 是不是完整的环境变量。默认不是：沿用现有约定，它是加在服务进程环境之上的变量。
   * 接上 `apps/server/src/providers/` 的启动计划时打开它，那份计划给出的就是完整环境（按白名单）。
   */
  envIsComplete?: boolean;
}

function envFor(input: StartSessionInput, options: AcpAdapterOptions): NodeJS.ProcessEnv {
  if (input.env === undefined) return process.env;
  return options.envIsComplete === true ? input.env : { ...process.env, ...input.env };
}

function signalNumber(signal: NodeJS.Signals | null): number | null {
  if (signal === null) return null;
  return constants.signals[signal] ?? null;
}

/**
 * 起一个官方程序进程，把它的输入输出接到一个 ACP 会话上。
 * 命令与参数原样照用：各家的 ACP 入口不一样，由注册表给（驱动不添自己的参数）。
 */
export function startAcpProcess(input: StartSessionInput, emit: (event: ProviderEvent) => void, options: AcpAdapterOptions = {}): AcpSession {
  const [binary, ...args] = input.command;
  if (binary === undefined) throw new Error('command is empty');

  const child = spawn(binary, args, { cwd: input.cwd, env: envFor(input, options), stdio: ['pipe', 'pipe', 'pipe'] });
  const stdin = child.stdin;
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdin === null || stdout === null || stderr === null) throw new Error('提供方进程没有标准输入输出，无法使用 ACP');

  let stderrTail = '';
  stderr.setEncoding('utf8');
  // stderr 是提供方自己的日志。只在进程异常退出时取末尾一小段放进错误信息。
  stderr.on('data', (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-2000);
  });
  stdin.on('error', () => {
    // 进程刚好结束时写入会报错；随后的 exited 事件才是事实来源。
  });

  let session: AcpSession;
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

  session = new AcpSession({
    emit,
    sink: {
      write: (line) => {
        stdin.write(line);
      },
    },
    cwd: input.cwd,
    client: options.client ?? ACP_CLIENT,
    resumeSessionId: input.resumeSessionId ?? null,
    onGiveUp: terminate,
    onKill: terminate,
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
  // 等标准输入输出都关掉再收尾：exit 可能先于最后一段输出到达。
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
  session.start();
  return session;
}

export function createAcpAdapter(options: AcpAdapterOptions = {}): ProviderAdapter {
  return {
    id: 'acp',
    capabilities: ACP_CAPABILITIES,
    startSession: (input, emit) => startAcpProcess(input, emit, options),
  };
}

/** 不带任何接线选项的驱动：不插入自己的环境变量，续接与否由 StartSessionInput 决定。 */
export const acpAdapter: ProviderAdapter = createAcpAdapter();
