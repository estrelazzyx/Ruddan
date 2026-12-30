/**
 * 带版本的快照缓存（FR-RMT-16：离线缓存可读，但不得覆盖更新的实时数据）。
 * 每一项都带版本（线程用 updatedAt）；来的数据版本不比现有的新，就不覆盖。
 */
export interface SnapshotCacheOptions<T> {
  keyOf: (value: T) => string;
  versionOf: (value: T) => number;
}

export interface SnapshotCache<T> {
  /**
   * 放入一批快照。
   * merge：只更新这些项；replace：这是一份完整列表，不在其中的项删掉。
   * 无论哪种，版本更旧的项不会覆盖版本更新的项。
   */
  putAll(values: readonly T[], mode?: 'merge' | 'replace'): void;
  get(key: string): T | undefined;
  /** 当前缓存的所有项。离线时照样读得到。 */
  all(): T[];
  delete(key: string): void;
  clear(): void;
  size(): number;
}

export function createSnapshotCache<T>(options: SnapshotCacheOptions<T>): SnapshotCache<T> {
  const items = new Map<string, { value: T; version: number }>();

  return {
    putAll(values, mode = 'merge') {
      const incoming = new Map<string, { value: T; version: number }>();
      for (const value of values) {
        const key = options.keyOf(value);
        const entry = { value, version: options.versionOf(value) };
        // 同一批里同一个键出现多次时取版本新的。
        const seen = incoming.get(key);
        if (seen === undefined || entry.version >= seen.version) incoming.set(key, entry);
      }
      if (mode === 'replace') {
        for (const key of [...items.keys()]) {
          if (!incoming.has(key)) items.delete(key);
        }
      }
      for (const [key, entry] of incoming) {
        const existing = items.get(key);
        if (existing === undefined || entry.version >= existing.version) items.set(key, entry);
      }
    },
    get: (key) => items.get(key)?.value,
    all: () => [...items.values()].map((entry) => entry.value),
    delete: (key) => {
      items.delete(key);
    },
    clear: () => {
      items.clear();
    },
    size: () => items.size,
  };
}
