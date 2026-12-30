import type { OutputChunk } from '@marina/contracts';

/** 有界的会话滚屏缓冲，与持久化的线程事件序号完全分离（§7.5）。 */
export class OutputBuffer {
  private readonly sequences = new Map<string, number>();
  private readonly streams = new Map<string, { data: Buffer; seq: number; truncated: boolean }>();
  private readonly listeners = new Set<(chunk: OutputChunk) => void>();

  constructor(privateLimit = 256 * 1024) {
    this.limit = privateLimit;
  }
  private readonly limit: number;

  append(threadId: string, bytes: Uint8Array, at: number): void {
    const previous = this.streams.get(threadId);
    const data = Buffer.concat([previous?.data ?? Buffer.alloc(0), bytes]);
    const seq = (this.sequences.get(threadId) ?? 0) + 1;
    this.sequences.set(threadId, seq);
    this.streams.set(threadId, {
      data: Buffer.from(data.subarray(-this.limit)), seq,
      truncated: (previous?.truncated ?? false) || data.length > this.limit,
    });
    const chunk = { threadId, seq, at, dataBase64: Buffer.from(bytes).toString('base64') };
    for (const listener of this.listeners) listener(chunk);
  }

  snapshot(threadId: string, maxBytes = this.limit): { dataBase64: string; seq: number; truncated: boolean } {
    const stream = this.streams.get(threadId);
    if (!stream) return { dataBase64: '', seq: this.sequences.get(threadId) ?? 0, truncated: false };
    return { dataBase64: stream.data.subarray(-maxBytes).toString('base64'), seq: stream.seq,
      truncated: stream.truncated || stream.data.length > maxBytes };
  }

  clear(threadId: string): void { this.streams.delete(threadId); }

  subscribe(listener: (chunk: OutputChunk) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
