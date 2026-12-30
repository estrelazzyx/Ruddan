import type { NotificationQueue, NotificationRecord } from './types.ts';

/** 内存里的队列，测试与桌面单进程用。要跨重启保留，请按 NotificationQueue 另写一个落盘的实现。 */
export function createMemoryQueue(): NotificationQueue {
  const records = new Map<string, NotificationRecord>();
  let revision = 0;

  const copy = (record: NotificationRecord): NotificationRecord => ({ ...record });

  return {
    put(record) {
      const existing = records.get(record.id);
      // 位置一旦分配就不变：覆盖同一条记录（改状态、记送达时间）不影响客户端的游标。
      const stored: NotificationRecord = { ...record, revision: existing?.revision ?? ++revision };
      records.set(record.id, stored);
      return copy(stored);
    },
    get: (id) => {
      const record = records.get(id);
      return record === undefined ? null : copy(record);
    },
    has: (id) => records.has(id),
    listAfter(after, limit) {
      const out: NotificationRecord[] = [];
      for (const record of records.values()) {
        if (record.revision <= after) continue;
        out.push(copy(record));
        if (out.length >= limit) break;
      }
      return out;
    },
    listUnresolved: () => [...records.values()].filter((record) => record.state !== 'resolved').map(copy),
    revision: () => revision,
    prune(before) {
      for (const [id, record] of records) {
        if (record.state === 'resolved' && record.stateChangedAt < before) records.delete(id);
      }
    },
  };
}
