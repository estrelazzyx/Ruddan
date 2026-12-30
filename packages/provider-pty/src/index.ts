import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { spawnPty } from './launch.ts';
export { spawnPty } from './launch.ts';
import type { ProviderCapabilities } from '@marina/contracts';
import type { ProviderAdapter, ProviderEvent, ProviderSession, StartSessionInput } from '@marina/provider-core';

/**
 * 第三层接入：在伪终端里原样运行命令，只保证“看得到、发得出、停得下”（FR-TRM-02）。
 *
 * 这一层拿不到结构化信号：读不懂屏幕输出，也不知道一个回合何时结束。
 * 所以能力声明里如实写“不支持”，由上层决定界面怎么展示，而不是靠猜。
 */
export const PTY_CAPABILITIES: ProviderCapabilities = {
  permissionModes: [],
  detectsTurnEnds: false,
  structuredRequests: false,
  reportsUsage: false,
  supportsFork: false,
  supportsRollback: false,
  supportsImageInput: false,
  supportsResume: false,
  output: 'terminal',
};

/**
 * 输出合并。终端类程序会连续吐出很多小块，逐块落库既慢又占事件序号，
 * 所以攒一小段时间再发。进程退出前一定冲干净，不丢尾巴。
 */
class OutputBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly flushTo: (data: Uint8Array) => void;
  private readonly windowMs: number;

  constructor(flushTo: (data: Uint8Array) => void, windowMs = 16) {
    this.flushTo = flushTo;
    this.windowMs = windowMs;
  }

  push(data: Buffer): void {
    this.chunks.push(data);
    this.size += data.length;
    if (this.size >= 256 * 1024) {
      this.flush();
      return;
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
      this.timer.unref();
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.chunks.length === 0) return;
    const data = Buffer.concat(this.chunks);
    this.chunks = [];
    this.size = 0;
    this.flushTo(data);
  }
}

export const ptyAdapter: ProviderAdapter = {
  id: 'pty',
  capabilities: PTY_CAPABILITIES,

  startSession(input: StartSessionInput, emit: (event: ProviderEvent) => void): ProviderSession {
    const [requested, ...args] = input.command;
    if (requested === undefined) throw new Error('command is empty');
    const env = { ...process.env, ...input.env };
    // node-pty 在程序不存在时不报错：spawn-helper 会以退出码 1 结束，一个字都不输出。
    // 用户只会看到会话莫名结束，所以启动前自己先查一遍。
    const file = locateExecutable(requested, input.cwd, env.PATH);
    if (file === null) throw new Error(`找不到可执行的程序“${requested}”`);
    const pty = spawnPty(file, args, {
      cwd: input.cwd,
      env,
      cols: input.cols ?? 120,
      rows: input.rows ?? 40,
      name: 'xterm-256color',
    });
    let alive = true;
    const output = new OutputBuffer((data) => emit({ type: 'output', data }));

    emit({ type: 'started', pid: pty.pid });
    pty.onData((data) => output.push(Buffer.from(data, 'utf8')));
    pty.onExit(({ exitCode, signal }) => {
      alive = false;
      output.flush();
      // node-pty 的退出回调里 signal 永远是数字，0 表示进程不是被信号结束的。
      emit({ type: 'exited', exitCode, signal: signal != null && signal > 0 ? signal : null });
    });

    return {
      get alive() {
        return alive;
      },
      writeRaw(data) { pty.write(data); },
      write(text) {
        pty.write(toKeystrokes(text));
      },
      // 这一层没有结构化请求可答复。按选项答复是做不到的事，所以明确失败，不假装成功。
      respond(_requestId, response) {
        if ('optionId' in response) throw new Error('终端驱动不支持按选项答复');
        pty.write(toKeystrokes(response.text));
      },
      // 伪终端里按下 Ctrl-C：把键值写进终端，由智能体自己决定如何响应。
      interrupt() {
        pty.write('\x03');
      },
      resize(cols, rows) {
        try {
          pty.resize(cols, rows);
        } catch {
          // 进程刚好退出的瞬间改窗口大小会抛错；随后的 exited 事件才是事实来源。
        }
      },
      kill() {
        try {
          pty.kill();
        } catch {
          // 同上。
        }
      },
    };
  },
};

/** 模拟键入：终端里回车是 CR，所以把换行统一成 CR，末尾补一个回车把这一行发出去。 */
function toKeystrokes(text: string): string {
  const normalized = text.replaceAll('\n', '\r');
  return normalized.endsWith('\r') ? normalized : `${normalized}\r`;
}

/** 找到可以直接启动的程序：带路径的就看它自己，不带路径的按 PATH 找。找不到或不可执行返回 null。 */
function locateExecutable(requested: string, cwd: string, searchPath: string | undefined): string | null {
  const candidates = requested.includes('/')
    ? [resolve(cwd, requested)]
    : (searchPath ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, requested));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 这一个不行就看下一个。
    }
  }
  return null;
}
