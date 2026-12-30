import { spawnPty } from '@marina/provider-pty';

/**
 * 伪终端后端。宿主只认这个接口，不认 node-pty，以后换成原生宿主时只换这一层（FR-TRM-07）。
 * 测试里换成一个假实现，不产生任何真实进程。
 */
export interface PtySpawnInput {
  command: string[];
  cwd: string;
  /** 会话进程拿到的全部环境变量。后端不得再并入自己的环境（FR-PRV-03）。 */
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface PtyExit {
  exitCode: number;
  signal: number | null;
}

export interface PtyHandle {
  readonly pid: number;
  onData(listener: (data: Uint8Array) => void): void;
  onExit(listener: (exit: PtyExit) => void): void;
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** 结束进程。 */
  kill(): void;
}

export interface PtyBackend {
  readonly name: string;
  /** 起不来时同步抛错，原因写在消息里。 */
  spawn(input: PtySpawnInput): PtyHandle;
}

/** MVP 用的后端：node-pty。 */
export class NodePtyBackend implements PtyBackend {
  readonly name = 'node-pty';

  spawn(input: PtySpawnInput): PtyHandle {
    const [file, ...args] = input.command;
    if (file === undefined) throw new Error('command is empty');
    const pty = spawnPty(file, args, {
      cwd: input.cwd,
      env: input.env,
      cols: input.cols,
      rows: input.rows,
      name: 'xterm-256color',
    });
    return {
      pid: pty.pid,
      onData: (listener) => pty.onData((data) => listener(Buffer.from(data, 'utf8'))),
      // node-pty 的退出回调里 signal 永远是数字，0 表示进程不是被信号结束的。
      onExit: (listener) =>
        pty.onExit(({ exitCode, signal }) => listener({ exitCode, signal: signal != null && signal > 0 ? signal : null })),
      write: (data) => pty.write(Buffer.from(data)),
      resize: (cols, rows) => pty.resize(cols, rows),
      kill: () => pty.kill(),
    };
  }
}
