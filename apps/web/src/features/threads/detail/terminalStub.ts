/**
 * 终端的打桩：打开、取当前画面、输入、改尺寸。
 * - agent 会话：智能体所在的终端。回合模拟往里写输出（见 shared/engine.ts）；这里的输入只回显。
 * - user 会话：用户自己的宿主终端，由 shell.ts 里的极简 shell 应答（FR-TRM-01、03）。
 * 纯逻辑，不依赖 React 与 DOM。
 *
 * 相对路径 import 一律带扩展名。
 */
import {
  TransportError,
  type StubContext,
  type StubMethods,
  type StubWorld,
  type TerminalSession,
  type ThreadSummary,
} from '../../../lib/transport.ts';
import { bytesToBase64, utf8 } from '../shared/bytes.ts';
import { accepted, requireThread } from '../shared/bridge.ts';
import { recordTerminalOutput, terminalScrollback } from '../shared/terminalStore.ts';
import { createShellState, feedShell, type ShellState } from './shell.ts';

function cwdOf(world: StubWorld, thread: ThreadSummary): string {
  return thread.cwd || '~';
}

/** 只有以终端接入的提供方才有原始终端可以看（FR-TRM-02）。 */
function requireTerminal(thread: ThreadSummary): void {
  if (thread.provider.capabilities.output !== 'terminal') {
    throw new TransportError('unsupported', '这个提供方不是以终端接入的，没有原始终端可以看。');
  }
}

export function createTerminalStub(world: StubWorld): Partial<StubMethods> {
  const shells = new Map<string, ShellState>();

  const shellFor = (threadId: string): ShellState => {
    let shell = shells.get(threadId);
    if (!shell) {
      shell = createShellState();
      shells.set(threadId, shell);
    }
    return shell;
  };

  /** 写一帧，并记进回滚缓冲，重新打开时还能看到。reset 为 true 表示让终端先清屏（补发当前画面时用）。 */
  const frame = (ctx: StubContext, threadId: string, session: TerminalSession, data: Uint8Array, reset = false): void => {
    recordTerminalOutput(ctx.world, threadId, session, data);
    ctx.push({
      type: 'terminal.output',
      threadId,
      session,
      dataBase64: bytesToBase64(data),
      foregroundPgid: session === 'agent' ? 4242 : null,
      ...(reset ? { reset: true } : {}),
    });
  };

  return {
    'terminal.open': (params, ctx) => {
      const thread = requireThread(ctx.world, params.threadId);
      if (params.session === 'agent') requireTerminal(thread);

      const scrollback = terminalScrollback(ctx.world, params.threadId, params.session);
      if (scrollback) {
        frame(ctx, params.threadId, params.session, utf8(scrollback), true);
      } else if (params.session === 'user') {
        frame(ctx, params.threadId, 'user', utf8(`Ruddan 宿主终端 · 输入 help 查看可用命令\r\n${cwdOf(ctx.world, thread)}$ `), true);
      }
      return { cols: 80, rows: 24 };
    },

    'terminal.snapshot': (params, ctx) => {
      if (!params.threadId) throw new TransportError('unsupported', '演示环境只支持按线程读取快照');
      requireTerminal(requireThread(ctx.world, params.threadId));
      return { dataBase64: bytesToBase64(utf8(terminalScrollback(ctx.world, params.threadId, 'agent'))), seq: 0, truncated: false };
    },

    'terminal.input': (params, ctx) => {
      const thread = requireThread(ctx.world, params.threadId);
      if ((params.session ?? 'agent') === 'agent') {
        requireTerminal(thread);
        frame(ctx, params.threadId, 'agent', utf8(params.data));
        return accepted();
      }
      const output = feedShell(shellFor(params.threadId), params.data, cwdOf(ctx.world, thread));
      if (output) frame(ctx, params.threadId, 'user', utf8(output));
      return accepted();
    },

    'terminal.resize': (params, ctx) => {
      requireThread(ctx.world, params.threadId);
      return accepted();
    },
  };
}
