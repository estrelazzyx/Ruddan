/**
 * 待办收件箱（FR-INB）。
 * 待办的生成与状态变更都由服务端持久化，多端一致（FR-INB-06）。
 */

import type { EvidenceStatus } from './review.ts';

/**
 * 待办的五类。前两类来自提供方的请求；后三类由线程状态推导，不另存一份，所以不会与线程状态不一致：
 * waiting 等待超时后升级来的（FR-INB-10）；review 线程就绪、等人审查；failed 失败待处理。
 */
export type InboxKind = 'approval' | 'question' | 'waiting' | 'review' | 'failed';

/**
 * 在待办项里能直接做什么。审批与提问必须答复；状态类的可以稍后处理或略过；
 * 等待超时升级来的那类只是提醒人回去看，动作用是点进去。
 */
export type InboxAction = 'respond' | 'review' | 'retry' | 'dismiss' | 'open';

/** 答复一条请求。选项标识原样透传给提供方，不改写（FR-PRM-03）。 */
export type InboxResponse = { optionId: string } | { text: string };

/** 选项原样透传提供方给出的内容。recommended 由提供方给出时才带上（FR-INB-11）。 */
export interface PermissionOption {
  id: string;
  label: string;
  recommended?: boolean;
  /** 仅在提供方明确给出选项语义时带上。 */
  behavior?: 'allow' | 'deny';
}

/** 首屏待办队列里的一项。字段取自收件箱投影（apps/server/src/inbox/board.ts）。 */
export interface InboxEntry {
  /** 稳定的标识：请求类用待办本身的标识，状态类是“类型:线程:状态事件的序号”。同一件事只出现一次（FR-INB-05）。 */
  id: string;
  kind: InboxKind;
  threadId: string;
  /** 请求类待办关联的提供方请求，用于线程内审批卡定位。 */
  requestId?: string | null;
  threadTitle: string;
  /** 线程所属的项目根；临时线程为 null。 */
  projectRoot: string | null;
  environmentId: string;
  /** 一句话摘要：智能体想做什么、问了什么，或出了什么事（FR-INB-02）。 */
  summary: string;
  /** 审查卡的当前验证状态，旧主机和未声明验证的项目可以省略。 */
  verification?: EvidenceStatus | 'running';
  /** 已经等了多久，毫秒。 */
  waitedMs: number;
  createdAt: number;
  action: InboxAction;
  /** 审批卡上显示的确切命令（FR-INB-03）。给不出时为 null。 */
  command: string[] | null;
  /** 审批卡上显示的要写入的文件。 */
  paths: string[] | null;
  /** 提供方给出的选项；没有就是 null。 */
  options: PermissionOption[] | null;
  recommendedOptionId: string | null;
  /** 发起请求的子智能体的名字（FR-PRM-04）。 */
  agentName: string | null;
  /** 被暂时收起时，到这个时刻重新出现；否则为 null（FR-INB-08）。 */
  snoozedUntil: number | null;
}

export interface InboxSummary {
  total: number;
  byKind: Record<InboxKind, number>;
  /** 等得最久的一项已经等了多久，毫秒。 */
  oldestWaitedMs: number;
}

export interface InboxListing {
  /** 只增不减。客户端拿它判断自己有没有漏掉变更；它落在数据库里，重启后接着涨。 */
  revision: number;
  /** 主机计算本次等待时长、稍后处理和计数的时刻（毫秒）。旧主机可能不返回。 */
  asOf?: number;
  items: InboxEntry[];
  summary: InboxSummary;
}

/** 收件箱有变化时发给所有设备的通知内容。它是全局的，不属于某一个线程的事件流。 */
export interface InboxChange {
  /** 包含稍后处理的变化。下方三组标识只描述首屏，若只有收起的项目变化，三组均为空。 */
  revision: number;
  added: string[];
  removed: string[];
  changed: string[];
  at: number;
}
