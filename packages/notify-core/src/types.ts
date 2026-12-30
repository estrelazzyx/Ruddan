/**
 * 通知核心（WP-10，FR-NTF）的类型。
 * 本包只做决定：要不要通知、什么时候通知、通知里写什么、哪些还没处理完。
 * 怎么送到设备上（系统通知、Web Push）由 Sink 实现，不在这里。
 */
import type { EnvironmentSettings, InboxEntry, NotificationKind, QuietHours, ThreadEvent } from '@marina/contracts';

export { type NotificationKind, type QuietHours };

/** 设置里与通知有关的那一部分。形状就是契约的 EnvironmentSettings.notifications。 */
export type NotificationSettings = EnvironmentSettings['notifications'];

/** 改设置时可以只给一部分，嵌套的两项也是逐键的：update({ kinds: { ready: false } }) 只关掉就绪这一类。 */
export interface NotificationSettingsPatch {
  enabled?: boolean;
  kinds?: Partial<Record<NotificationKind, boolean>>;
  privacyMode?: boolean;
  quietHours?: Partial<QuietHours>;
}

/** 五类事件。与契约的 NotificationKind 相同；顺序也是从最急到最不急。 */
export const NOTIFICATION_KINDS: readonly NotificationKind[] = ['approval', 'question', 'ready', 'failed', 'quota'];

/**
 * 一件值得通知的事。由 signals.ts 从契约的线上形状转出来，调用方也可以自己构造。
 * 同一件事重发时 key 必须相同：队列靠它去重（FR-NTF-06「同一事件不重复打扰」）。
 */
export interface Signal {
  kind: NotificationKind;
  key: string;
  threadId: string;
  /** 点通知直达的待办或卡片（FR-NTF-09）。就绪、失败、额度三类没有待办，为 null。 */
  itemId: string | null;
  /** 提供方那边的请求标识。审批与提问用它对上「已处理」的事件。 */
  requestId: string | null;
  at: number;
  environmentId: string;
  /** 下面三项是正文。隐私模式下不会发到任何推送服务，只留在主机的队列里。 */
  threadTitle: string | null;
  projectRoot: string | null;
  summary: string | null;
}

export type NotificationState =
  /** 还没处理完。 */
  | 'pending'
  /** 客户端确认收到，但事情还没办。 */
  | 'acknowledged'
  /** 已经不欠用户一个动作（例如审批已答复）。 */
  | 'resolved';

/**
 * 队列里的一条。需要人介入的事件在服务端保留，客户端上线后按它对账（FR-NTF-11）。
 * 横幅通知只是提醒，真正的依据是这张队列。
 */
export interface NotificationRecord {
  /** 稳定标识，就是 Signal.key。 */
  id: string;
  kind: NotificationKind;
  threadId: string;
  itemId: string | null;
  requestId: string | null;
  environmentId: string;
  at: number;
  threadTitle: string | null;
  projectRoot: string | null;
  summary: string | null;
  state: NotificationState;
  stateChangedAt: number;
  /** 最近一次成功交给 Sink 的时间；从没发出去过为 null。补发只看它（FR-NTF-10）。 */
  deliveredAt: number | null;
  /** 在队列里的位置，由队列分配，只增不减。客户端拿它当游标。 */
  revision: number;
}

export interface NotificationQueue {
  /** 写入或整条覆盖。revision 由队列分配（已存在的记录保持不变），返回存下来的那条。 */
  put(record: NotificationRecord): NotificationRecord;
  get(id: string): NotificationRecord | null;
  has(id: string): boolean;
  /** 位置大于 revision 的记录，按位置升序，最多 limit 条。 */
  listAfter(revision: number, limit: number): NotificationRecord[];
  /** 所有还没解决的记录（pending 与 acknowledged）。 */
  listUnresolved(): NotificationRecord[];
  /** 队列里最大的位置；队列是空的时为 0。 */
  revision(): number;
  /** 删掉这个时间之前解决的记录。 */
  prune(before: number): void;
}

/** 发给设备的内容。隐私模式下只有通用内容，见 content.ts。 */
export interface NotificationContent {
  kind: NotificationKind;
  /** 这一批里有几条记录。 */
  count: number;
  title: string;
  body: string;
  /**
   * 直达目标，只有这一批恰好一条、且不是隐私模式时才有（FR-NTF-09）。
   * 隐私模式下为 null：客户端收到后先解锁，再按 afterCursor 从队列里取正文（FR-NTF-08）。
   */
  target: { threadId: string; itemId: string | null; environmentId: string } | null;
  /** 这一批第一条记录在队列里的位置减一。客户端从这里之后拉就是对账。 */
  afterCursor: number;
  /** true 表示只有通用内容。 */
  generic: boolean;
}

/** 把内容送到设备上。系统通知、Web Push 各实现一个。抛错或拒绝都不会打断队列。 */
export interface Sink {
  /** 序号供宿主逐设备确认送达，不进入网络载荷。 */
  deliver(content: NotificationContent, revisions?: readonly number[]): void | Promise<void>;
  /** 给人看的名字，只用于日志。 */
  readonly name?: string;
}

/** 定时器注入：测试里用假时钟，窗口与免打扰都能精确断言。 */
export type TimerSetter = (callback: () => void, ms: number) => unknown;
export type TimerClearer = (handle: unknown) => void;

/** 文案。默认是中文；界面要换语言时整份传入。 */
export interface NotificationLabels {
  appName: string;
  /** 单条时正文里的事件类型。 */
  kind: Record<NotificationKind, string>;
  /** 多条合并时的标题；{n} 会换成条数。 */
  merged: Record<NotificationKind, string>;
  /** 隐私模式下只有一条时的正文。 */
  genericOne: Record<NotificationKind, string>;
  /** 隐私模式下有多条时的正文；{n} 会换成条数。 */
  genericMany: Record<NotificationKind, string>;
  untitled: string;
}

/** 从契约的线上形状转成 Signal 的入参类型，集中放在这里免得各处重复。 */
export type { InboxEntry, ThreadEvent };
