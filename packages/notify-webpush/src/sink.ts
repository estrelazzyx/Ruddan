/**
 * 把一条通知推给所有登记过的浏览器。
 * 形状上就是 @marina/notify-core 的 Sink（deliver 一个内容），可以直接交给 createNotificationEngine。
 *
 * 隐私模式（FR-NTF-08）：这里从不往内容里加线程信息。内容是通用的，发出去的就是通用的；
 * 浏览器收到后先让用户解锁，再按 afterCursor 从主机的队列里取正文。
 */
import { utf8 } from './bytes.ts';
import { MAX_PAYLOAD_BYTES } from './encryption.ts';
import { createWebPushSender, type SendOptions, type SenderOptions, type WebPushSender } from './send.ts';
import { WebPushError, type PushSubscription, type SendOutcome, type SubscriptionSource, type Urgency, type WebPushMessage } from './types.ts';

export type { SenderOptions };

/** 默认的紧急程度：审批与提问最急；额度用尽最不急。推送服务在省电模式下可能只投递高紧急度的。 */
export const DEFAULT_URGENCY: Readonly<Record<WebPushMessage['kind'], Urgency>> = {
  approval: 'high',
  question: 'high',
  ready: 'normal',
  failed: 'normal',
  quota: 'low',
};

/**
 * 浏览器点开通知后去的页面地址。只用游标与线程、待办的标识，从不把标题、项目名拼进地址。
 * 隐私模式下只有游标（那时 target 本来就是 null）。
 */
export function defaultLinkFor(baseUrl: string): (message: WebPushMessage) => string {
  return (message) => {
    const url = new URL(baseUrl);
    if (message.generic || message.target === null) {
      url.searchParams.set('after', String(message.afterCursor));
      return url.toString();
    }
    url.searchParams.set('thread', message.target.threadId);
    if (message.target.itemId !== null) url.searchParams.set('item', message.target.itemId);
    return url.toString();
  };
}

export interface WebPushSinkOptions extends SenderOptions {
  subscriptions: SubscriptionSource;
  linkFor?: (message: WebPushMessage) => string | null;
  urgencyFor?: (kind: WebPushMessage['kind']) => Urgency;
  /** 某个订阅不存在了（推送服务回了 404 或 410）。来源是存储时会自动删掉；这里是告诉别处也清一下。 */
  onGone?: (subscriptionId: string) => void;
  onResult?: (result: { subscriptionId: string; outcome: SendOutcome }) => void;
}

export interface WebPushSink {
  readonly name: string;
  /**
   * 推给所有订阅。一个都没送到、又不是「订阅都失效了」的时候抛 WebPushError：
   * 上层据此记为失败，稍后补发（FR-NTF-10）。错误信息里只有各类结果的个数。
   */
  deliver(message: WebPushMessage): Promise<void>;
  readonly sender: WebPushSender;
}

/** 序列化成浏览器收到的内容。太大时退成只有通用内容的版本，不带链接。 */
export function serializeMessage(message: WebPushMessage, link: string | null): Uint8Array {
  const full = link === null ? { ...message } : { ...message, url: link };
  const bytes = utf8(JSON.stringify(full));
  if (bytes.byteLength <= MAX_PAYLOAD_BYTES) return bytes;
  // 宁可少说，也不能因为一条通知太大而什么都发不出去。
  return utf8(
    JSON.stringify({
      kind: message.kind,
      count: message.count,
      title: 'Ruddan',
      body: `有 ${message.count} 条新的提醒`,
      target: null,
      afterCursor: message.afterCursor,
      generic: true,
    }),
  );
}

type Tally = Record<'ok' | 'gone' | 'rejected' | 'rate_limited' | 'unavailable' | 'network' | 'invalid', number>;

function describe(tally: Tally): string {
  const names: Record<keyof Tally, string> = {
    ok: '已送到',
    gone: '订阅已失效',
    rejected: '被拒绝',
    rate_limited: '被限流',
    unavailable: '推送服务不可用',
    network: '联系不上',
    invalid: '订阅或内容不合法',
  };
  return (Object.keys(names) as Array<keyof Tally>)
    .filter((key) => tally[key] > 0)
    .map((key) => `${names[key]} ${tally[key]}`)
    .join('，');
}

export function createWebPushSink(options: WebPushSinkOptions): WebPushSink {
  const sender = createWebPushSender(options);
  const store = typeof options.subscriptions === 'function' ? null : options.subscriptions;
  const source: () => readonly PushSubscription[] =
    store === null ? (options.subscriptions as () => readonly PushSubscription[]) : () => store.list();
  const urgencyFor: (kind: WebPushMessage['kind']) => Urgency =
    options.urgencyFor ?? ((kind) => DEFAULT_URGENCY[kind]);

  async function deliver(message: WebPushMessage): Promise<void> {
    const subscriptions = source();
    // 没有登记过浏览器：不算失败。
    if (subscriptions.length === 0) return;
    const payload = serializeMessage(message, options.linkFor?.(message) ?? null);
    const sendOptions: SendOptions = { urgency: urgencyFor(message.kind), topic: message.kind };
    const tally: Tally = { ok: 0, gone: 0, rejected: 0, rate_limited: 0, unavailable: 0, network: 0, invalid: 0 };
    // 一个一个发：对推送服务温和一些，也好让失效的订阅按顺序清掉。
    for (const subscription of subscriptions) {
      const outcome = await sender.send(subscription, payload, sendOptions);
      tally[outcome.ok ? 'ok' : outcome.reason] += 1;
      options.onResult?.({ subscriptionId: subscription.id, outcome });
      if (!outcome.ok && outcome.reason === 'gone') {
        store?.remove(subscription.id);
        options.onGone?.(subscription.id);
      }
    }
    // 一个都没送到。订阅全失效了不算故障；其余情况交给上层记为失败、稍后补发。
    if (tally.ok === 0 && tally.gone < subscriptions.length) {
      throw new WebPushError('unreachable', `没有送到任何设备：${describe(tally)}`);
    }
  }

  return { name: 'webpush', deliver, sender };
}
