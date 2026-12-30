/** 每个线程已应用到的最后一个序号。做成接口，将来可以换成本地持久化。 */
export interface CursorStore {
  /** 没记录过时返回 0。 */
  get(threadId: string): number;
  set(threadId: string, seq: number): void;
}

export function createMemoryCursorStore(): CursorStore {
  const cursors = new Map<string, number>();
  return {
    get: (threadId) => cursors.get(threadId) ?? 0,
    set: (threadId, seq) => {
      cursors.set(threadId, seq);
    },
  };
}
