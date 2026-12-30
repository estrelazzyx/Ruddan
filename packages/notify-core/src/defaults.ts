import type { NotificationLabels, NotificationKind, NotificationSettings } from './types.ts';

/** 与契约的 DEFAULT_ENVIRONMENT_SETTINGS.notifications 一致。 */
export const DEFAULT_NOTIFICATION_SETTINGS: Readonly<NotificationSettings> = {
  enabled: true,
  kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
  privacyMode: false,
  quietHours: { enabled: false, start: '22:00', end: '08:00' },
};

/** 默认文案（中文）。{n} 是条数。 */
export const DEFAULT_LABELS: Readonly<NotificationLabels> = {
  appName: 'Ruddan',
  kind: {
    approval: '需要你审批',
    question: '需要你回答',
    ready: '线程已就绪',
    failed: '线程失败了',
    quota: '额度已用尽',
  },
  merged: {
    approval: '{n} 项需要你审批',
    question: '{n} 个问题等你回答',
    ready: '{n} 个线程已就绪',
    failed: '{n} 个线程失败了',
    quota: '额度已用尽',
  },
  genericOne: {
    approval: '有一个待审批',
    question: '有一个问题等你回答',
    ready: '有线程已就绪',
    failed: '有线程失败了',
    quota: '额度已用尽',
  },
  genericMany: {
    approval: '有 {n} 个待审批',
    question: '有 {n} 个问题等你回答',
    ready: '有 {n} 个线程已就绪',
    failed: '有 {n} 个线程失败了',
    quota: '额度已用尽',
  },
  untitled: '未命名线程',
};

export function fill(template: string, count: number): string {
  return template.replaceAll('{n}', String(count));
}

/** 默认立刻发出第一条的类别。验收是「发起审批后 3 秒内收到」（FR-NTF-01）。 */
export const DEFAULT_URGENT_KINDS: readonly NotificationKind[] = ['approval', 'question'];

/** 合并窗口：一分钟内的同类通知合并成一条（FR-NTF-09）。 */
export const MERGE_WINDOW_MS = 60_000;
/** 补发时最多回看多久（FR-NTF-10）。 */
export const CATCH_UP_MAX_AGE_MS = 24 * 60 * 60_000;
