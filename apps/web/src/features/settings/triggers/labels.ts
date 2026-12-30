import type { TriggerRunState, TriggerView, TriggerWhen } from '../../../lib/transport.ts';

const labels: Record<TriggerRunState, [string, string]> = {
  queued: ['排队中', 'Queued'], checking: ['预检中', 'Checking'], running: ['执行中', 'Running'],
  waiting: ['待处理', 'Needs input'], completed: ['已完成', 'Completed'], stopped: ['已停止', 'Stopped'],
  denied: ['已拒绝', 'Denied'], failed: ['失败', 'Failed'], skipped: ['错过，已跳过', 'Missed and skipped'],
  timeout: ['预检超时', 'Precheck timed out'], cancelled: ['派发已取消', 'Dispatch cancelled'],
  unconfirmed: ['待核实，未重发', 'Unconfirmed, not resent'], busy: ['队列已满，未派发', 'Queue full, not sent'],
};

export const stateName = (state: TriggerRunState, en: boolean) => labels[state]?.[en ? 1 : 0] ?? state;
export const version = (rule: TriggerView) => ({ id: rule.id, expectedRevision: rule.revision });

export function timing(when: TriggerWhen, en: boolean) {
  if (when.kind === 'webhook') {
    const label = when.signed ? (en ? 'Signed webhook' : '已签名 Webhook') : (en ? 'Unsigned webhook' : '未签名 Webhook');
    return label + ' · ' + when.ratePerMinute + (en ? ' per minute' : ' 次/分钟');
  }
  return when.kind === 'interval' ? (en ? 'Every ' + when.minutes + ' min' : '每 ' + when.minutes + ' 分钟')
    : when.expression + ' · ' + when.timeZone;
}

export function instant(at: number, en: boolean, zone?: string) {
  return new Date(at).toLocaleString(en ? 'en-GB' : 'zh-CN', {
    timeZone: zone, month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}
