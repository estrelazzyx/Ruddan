/**
 * 终端的回滚缓冲：重新打开终端时能看到之前的输出。按线程与会话分开保存（FR-TRM-03）。
 * 纯逻辑。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createUtf8StreamDecoder } from './bytes.ts';
import type { StubWorld, TerminalSession } from '../../../lib/transport.ts';

/** 最多留 64 KiB 的文本，再早的丢掉。 */
const MAX_CHARS = 65_536;

type SessionBuffer = { text: string; decode: (chunk: Uint8Array) => string };

const buffers = new WeakMap<StubWorld, Map<string, SessionBuffer>>();

function bufferFor(world: StubWorld, threadId: string, session: TerminalSession): SessionBuffer {
  let map = buffers.get(world);
  if (!map) {
    map = new Map();
    buffers.set(world, map);
  }
  const key = `${threadId}:${session}`;
  let buffer = map.get(key);
  if (!buffer) {
    // 解码器带着多字节字符的半截状态，所以每个会话只建一次。
    buffer = { text: '', decode: createUtf8StreamDecoder() };
    map.set(key, buffer);
  }
  return buffer;
}

export function recordTerminalOutput(
  world: StubWorld,
  threadId: string,
  session: TerminalSession,
  data: Uint8Array,
): void {
  const buffer = bufferFor(world, threadId, session);
  const next = buffer.text + buffer.decode(data);
  buffer.text = next.length > MAX_CHARS ? next.slice(-MAX_CHARS) : next;
}

export function terminalScrollback(world: StubWorld, threadId: string, session: TerminalSession): string {
  return bufferFor(world, threadId, session).text;
}
