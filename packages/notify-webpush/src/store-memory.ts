import type { PushSubscription, PushSubscriptionStore } from './types.ts';

/** 内存里的订阅存储，测试与桌面单进程用。要跨重启保留，请按 PushSubscriptionStore 另写一个落盘的实现。 */
export function createMemorySubscriptionStore(): PushSubscriptionStore {
  const subscriptions = new Map<string, PushSubscription>();
  return {
    put: (subscription) => {
      subscriptions.set(subscription.id, { ...subscription, keys: { ...subscription.keys } });
    },
    get: (id) => {
      const found = subscriptions.get(id);
      return found === undefined ? null : { ...found, keys: { ...found.keys } };
    },
    list: () => [...subscriptions.values()].map((found) => ({ ...found, keys: { ...found.keys } })),
    remove: (id) => subscriptions.delete(id),
  };
}
