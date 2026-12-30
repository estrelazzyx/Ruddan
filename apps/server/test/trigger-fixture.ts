import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { TriggerRule, TriggerView } from '@marina/contracts';
import type { TriggerClock } from '../src/triggers/service.ts';
import { jobHost } from './job-host.ts';
import { waitFor } from './helpers.ts';

export const minute = 60000;
export const epoch = Date.parse('2025-01-06T08:00:00Z');
export const revision = (item: TriggerView) => ({ id: item.id, expectedRevision: item.revision });

/** 不创建系统定时任务，也不读取真实主机配置。每个测试使用自己的时钟、临时仓库和模拟驱动。 */
export class ManualClock implements TriggerClock {
  time = epoch;
  readonly alarms = new Map<() => void, number>();
  now() { return this.time; }
  alarm(ms: number, fire: () => void) {
    this.alarms.set(fire, this.now() + ms);
    return () => { this.alarms.delete(fire); };
  }
  advance(ms: number) {
    this.time += ms;
    for (const [fire, at] of [...this.alarms]) {
      if (at <= this.time && this.alarms.delete(fire)) fire();
    }
  }
}

export async function triggerHost(t: TestContext) {
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock });
  const rule: TriggerRule = {
    name: '汇总项目', driverId: 'claude', model: 'test-model', prompt: '只检查测试仓库',
    environmentId: f.app.getStatus().environmentId, projectId: f.repo, precheckTimeoutMs: 1500,
    when: { kind: 'interval', minutes: 1, misfire: 'skip', maxCatchUp: 3 },
  };
  const save = async (change: Partial<TriggerRule> = {}, secret?: string, edit?: TriggerView) =>
    (await f.call('trigger.save', { commandId: randomUUID(), rule: { ...rule, ...change }, secret,
      edit: edit && revision(edit) })).trigger;
  const set = async (item: TriggerView, enabled: boolean) =>
    (await f.call('trigger.setEnabled', { ...revision(item), enabled })).trigger;
  const list = () => f.app.ctx.triggers.repo.list('http://127.0.0.1');
  const settled = () => waitFor(() => !list().runs.some(r => ['queued','checking','running'].includes(r.state)), '本轮任务完成');
  return { clock, f, rule, save, set, list, settled };
}
