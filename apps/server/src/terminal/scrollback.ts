import type { TerminalScrollback } from './types.ts';

/**
 * 用户终端的滚屏：只留在内存里，有上限，进程结束就清空。
 * 和线程自己的输出缓冲（apps/server/src/output.ts，按线程存智能体终端的输出）是两套，互不相干（FR-TRM-03）。
 */
export class Scrollback {
  private data = Buffer.alloc(0);
  private lastSeq = 0;
  private truncated = false;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  /** 追加一段输出。带上宿主的帧序号时，不比上一帧新的帧会被丢掉，所以补发的和实时的谁先到都不影响结果。 */
  append(bytes: Uint8Array, seq?: number): void {
    if (seq !== undefined && seq <= this.lastSeq) return;
    const merged = Buffer.concat([this.data, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)]);
    this.lastSeq = seq ?? this.lastSeq + 1;
    this.truncated = this.truncated || merged.length > this.limit;
    this.data = Buffer.from(merged.subarray(-this.limit));
  }

  /** 标明手里的内容不是从头开始的（例如宿主留着的那一段之前还有输出，但已经被挤掉了）。 */
  markTruncated(): void {
    this.truncated = true;
  }

  snapshot(maxBytes = this.limit): TerminalScrollback {
    const size = Math.max(0, Math.min(Math.floor(maxBytes), this.limit));
    // subarray(-0) 等于 subarray(0)，会把整个缓冲都给出去，所以 0 要单独处理。
    const visible = size === 0 ? Buffer.alloc(0) : this.data.subarray(-size);
    return {
      dataBase64: visible.toString('base64'),
      seq: this.lastSeq,
      truncated: this.truncated || this.data.length > size,
    };
  }
}
