import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ActivityEntry } from '../../lib/transport.ts';
import { activityDuration, activityKey, activityQuery, appendActivity, defaultFilters } from './activity.ts';

const now = 1_800_000_000_000;
const row: ActivityEntry = {
  at: now, threadId: 'one', seq: 3, threadTitle: '示例线程', name: 'shell', command: 'git status',
  kind: 'command', status: 'pending', durationMs: null, durationSource: null,
};

it('FR-OPS-05 活动默认跨线程查看一周，切换筛选或刷新不沿用旧游标', () => {
  assert.deepEqual(activityQuery(defaultFilters, now), { limit: 25, since: now - 7 * 86_400_000 });
  assert.deepEqual(activityQuery({ kind: 'command', days: 1, thread: row }, now), {
    kind: 'command', since: now - 86_400_000, limit: 25, threadId: 'one',
  });
  assert.deepEqual(activityQuery({ kind: 'tool', days: null }, now), { kind: 'tool', limit: 25 });
});

it('FR-OPS-05 同时刻的不同线程和调用分别展示，翻页去除重叠，刷新替换旧数据', () => {
  const other = { ...row, threadId: 'two' };
  const later = { ...row, seq: 4 };
  assert.notEqual(activityKey(row), activityKey(other));
  assert.notEqual(activityKey(row), activityKey(later));
  const updated = { ...row, status: 'ok' as const };
  const next = { at: now, seq: 3, threadId: 'two' };
  const page = { items: [updated, other], next };
  const before = { ...next, threadId: 'one' };
  const existing = [later, row];
  assert.deepEqual(appendActivity(existing, page, { before }), { items: [later, updated, other], next });
  assert.deepEqual(appendActivity(existing, page, {}), page);
  assert.deepEqual(existing, [later, row]);
  assert.equal(appendActivity(existing, page, { before: next }).next, null);
});

it('FR-OPS-05 观测时差有明确标注，耗时未知不能误报为 0', () => {
  assert.equal(activityDuration(row, 'zh-CN'), '耗时未知');
  assert.equal(activityDuration({ durationMs: 0, durationSource: 'reported' }, 'zh-CN'), '耗时 0 毫秒');
  assert.equal(activityDuration({ durationMs: 590, durationSource: 'observed' }, 'en'), 'Observed 590 ms');
  assert.equal(activityDuration({ durationMs: 61_020, durationSource: 'observed' }, 'zh-CN'), '观测耗时 1 分 1.02 秒');
  assert.equal(activityDuration({ durationMs: 1203, durationSource: 'reported' }, 'en'), 'Duration 1.203 s');
  assert.equal(activityDuration({ durationMs: -2, durationSource: 'observed' }, 'en'), 'Duration unknown');
});
