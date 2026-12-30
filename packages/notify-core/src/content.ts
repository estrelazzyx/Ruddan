/**
 * 通知里写什么。
 *
 * 两条硬规则，都靠这里的函数在构造上保证，而不是靠调用方小心：
 * - 默认内容只有线程标题与事件类型，不含代码、摘要与密钥（FR-NTF-03）。
 * - 隐私模式的内容只看类别与条数，函数根本拿不到记录，所以线程标题与项目名不可能出现在里面（FR-NTF-08）。
 */
import { DEFAULT_LABELS, fill } from './defaults.ts';
import type {
  NotificationContent,
  NotificationKind,
  NotificationLabels,
  NotificationRecord,
} from './types.ts';

/** 标题最长保留这么多字，超出的截断并加省略号。推送载荷有上限，标题也不该占满通知栏。 */
export const MAX_TITLE_LENGTH = 80;

/** 按字符（不是按 UTF-16 单元）截断，不会把表情或汉字切成两半。 */
export function clip(text: string, max: number = MAX_TITLE_LENGTH): string {
  const characters = Array.from(text);
  return characters.length <= max ? text : `${characters.slice(0, max - 1).join('')}…`;
}

/** 隐私模式的内容：只有「有一个待审批」这类通用内容，不带任何可识别的信息。 */
export function genericContent(
  kind: NotificationKind,
  count: number,
  afterCursor: number,
  labels: NotificationLabels = DEFAULT_LABELS,
): NotificationContent {
  if (!Number.isInteger(count) || count < 1) throw new Error('条数必须是正整数');
  const template = count === 1 ? labels.genericOne[kind] : labels.genericMany[kind];
  return {
    kind,
    count,
    title: labels.appName,
    body: fill(template, count),
    target: null,
    afterCursor,
    generic: true,
  };
}

export interface RenderInput {
  kind: NotificationKind;
  records: readonly NotificationRecord[];
  afterCursor: number;
  privacyMode: boolean;
  labels?: NotificationLabels;
}

/** 一批记录的通知内容。一条时直达那条；多条时合并成一句，并说明来自几个线程。 */
export function renderContent(input: RenderInput): NotificationContent {
  const labels = input.labels ?? DEFAULT_LABELS;
  const { kind, records, afterCursor } = input;
  if (records.length === 0) throw new Error('没有记录就没有内容');
  if (input.privacyMode) return genericContent(kind, records.length, afterCursor, labels);

  const first = records[0];
  if (first === undefined) throw new Error('没有记录就没有内容');
  const title = clip(first.threadTitle ?? labels.untitled);
  if (records.length === 1) {
    return {
      kind,
      count: 1,
      title,
      // 只有事件类型。摘要、命令、代码一律不进通知。
      body: labels.kind[kind],
      target: { threadId: first.threadId, itemId: first.itemId, environmentId: first.environmentId },
      afterCursor,
      generic: false,
    };
  }
  const threads = new Set(records.map((record) => record.threadId));
  if (threads.size === 1) {
    return {
      kind,
      count: records.length,
      title,
      body: `${labels.kind[kind]}（${records.length} 条）`,
      target: null,
      afterCursor,
      generic: false,
    };
  }
  return {
    kind,
    count: records.length,
    title: fill(labels.merged[kind], records.length),
    body: `来自 ${threads.size} 个线程，打开查看`,
    target: null,
    afterCursor,
    generic: false,
  };
}
