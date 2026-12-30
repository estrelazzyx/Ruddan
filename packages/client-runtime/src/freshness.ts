import type { SubscriptionEngine } from './subscription.ts';
import type { FreshnessSnapshot } from './types.ts';

export interface FreshnessOptions {
  engine: SubscriptionEngine;
  now?: () => number;
}

/**
 * 数据新鲜度。和传输健康分开：传输可以一直是「已连接」，但很长时间没有新数据到达，
 * 这时健康信号不变，「最后一次拿到数据的时间」却在变旧（FR-RMT-16）。
 */
export interface FreshnessTracker {
  /** 拿到了一份快照。 */
  noteData(): void;
  /** 拿到了一条事件。 */
  noteEvent(): void;
  setConnected(value: boolean): void;
  snapshot(): FreshnessSnapshot;
}

export function createFreshness(options: FreshnessOptions): FreshnessTracker {
  const now = options.now ?? Date.now;
  let lastDataAt: number | null = null;
  let lastEventAt: number | null = null;
  let connected = false;

  options.engine.onDelivered(() => {
    lastEventAt = now();
    lastDataAt = lastEventAt;
  });

  return {
    noteData: () => {
      lastDataAt = now();
    },
    noteEvent: () => {
      lastEventAt = now();
      lastDataAt = lastEventAt;
    },
    setConnected: (value) => {
      connected = value;
    },
    snapshot: () => {
      const counts = options.engine.counts();
      return {
        lastDataAt,
        lastEventAt,
        behind: options.engine.isBehind(),
        subscribed: counts.subscribed,
        live: counts.live,
        connected,
      };
    },
  };
}
