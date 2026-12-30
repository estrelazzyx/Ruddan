import assert from 'node:assert/strict';
import { it } from 'node:test';
import { LimitWindows } from './limits.ts';

const NOW = Date.UTC(2026, 10, 13, 8);
const HOUR = 3_600_000;
const FIRST = NOW + HOUR;
const SECOND = NOW + 48 * HOUR;

function snapshot(usedPercent: number, secondary = 20) {
  return {
    type: 'usage.limits' as const,
    primary: { usedPercent, resetsAt: FIRST, windowDurationMins: 300 },
    secondary: { usedPercent: secondary, resetsAt: SECOND, windowDurationMins: 10080 },
  };
}

it('FR-USE-04 每个实例只展示最新的主次窗口，同实例不同线程反复上报不会累加', () => {
  const limits = new LimitWindows();
  limits.add('Codex A', NOW, snapshot(16.2), NOW);
  limits.add('Codex B', NOW - 100, snapshot(55.5, 40), NOW);
  limits.add('Codex A', NOW - 200, snapshot(99, 78), NOW);
  assert.deepEqual(limits.result(), [
    { label: 'Codex A · 5h', usedPct: 16.2, resetAt: FIRST },
    { label: 'Codex A · 7d', usedPct: 20, resetAt: SECOND },
    { label: 'Codex B · 5h', usedPct: 55.5, resetAt: FIRST },
    { label: 'Codex B · 7d', usedPct: 40, resetAt: SECOND },
  ]);
});

it('FR-USE-04 限流报警与快照指向同一重置时间时仅更新对应窗口，结果可重复读取', () => {
  const limits = new LimitWindows();
  limits.add('Codex', NOW, { type: 'rate.limited', resetAt: SECOND }, NOW);
  limits.add('Codex', NOW - 1, { type: 'rate.limited', resetAt: SECOND }, NOW);
  limits.add('Codex', NOW - 2, snapshot(12, 99), NOW);
  const expected = [
    { label: 'Codex · 5h', usedPct: 12, resetAt: FIRST },
    { label: 'Codex · 7d', usedPct: 100, resetAt: SECOND },
  ];
  assert.deepEqual(limits.result(), expected);
  assert.deepEqual(limits.result(), expected);
});

it('FR-USE-04 同时或更晚的限流无重置时间时不重复已满窗口，后续新快照可解除限流', () => {
  const limits = new LimitWindows();
  limits.add('A', NOW, snapshot(100), NOW);
  limits.add('A', NOW, { type: 'rate.limited', resetAt: null }, NOW);
  limits.add('B', NOW, snapshot(36), NOW);
  limits.add('B', NOW - 100, { type: 'rate.limited', resetAt: FIRST }, NOW);
  assert.deepEqual(limits.result().map(row => row.usedPct), [100, 20, 36, 20]);
});

it('FR-USE-04 已知重置时间优先精确匹配，不误归到另一个已满但重置时间未知的窗口', () => {
  const limits = new LimitWindows();
  limits.add('Codex', NOW, { type: 'rate.limited', resetAt: SECOND }, NOW);
  limits.add('Codex', NOW - 1, { type: 'usage.limits',
    primary: { usedPercent: 100, resetsAt: null }, secondary: { usedPercent: 80, resetsAt: SECOND } }, NOW);
  assert.deepEqual(limits.result(), [
    { label: 'Codex · 主窗口', usedPct: 100, resetAt: null },
    { label: 'Codex · 次窗口', usedPct: 100, resetAt: SECOND },
  ]);
});

it('FR-USE-04 较新的重置和空快照压住旧报警、旧窗口，过期信息不会重新出现', () => {
  const limits = new LimitWindows();
  limits.add('A', NOW - 1, { type: 'usage.limits', primary: null, secondary: { usedPercent: 30, resetsAt: NOW } }, NOW);
  limits.add('A', NOW - 2, snapshot(80, 60), NOW);
  limits.add('A', NOW - 3, { type: 'rate.limited', resetAt: FIRST }, NOW);
  limits.add('B', NOW - 4, { type: 'rate.limited', resetAt: NOW - 1 }, NOW);
  limits.add('B', NOW - 5, { type: 'rate.limited', resetAt: FIRST }, NOW);
  limits.add('C', NOW - 6, { type: 'usage.limits', primary: null, secondary: null }, NOW);
  limits.add('C', NOW - 7, snapshot(5, 10), NOW);
  assert.deepEqual(limits.result(), []);
});

it('FR-USE-04 无重置时间按已知窗口或一天过期，临时过载不等于额度耗尽', () => {
  const limits = new LimitWindows();
  limits.add('A', NOW - 5 * HOUR, { type: 'usage.limits',
    primary: { usedPercent: 35, resetsAt: null, windowDurationMins: 300 },
    secondary: { usedPercent: 0, resetsAt: null } }, NOW);
  limits.add('B', NOW - 6 * HOUR, { type: 'rate.limited', resetAt: null }, NOW);
  limits.add('C', NOW - 24 * HOUR, { type: 'rate.limited', resetAt: null }, NOW);
  limits.add('D', NOW - 25 * HOUR, { type: 'usage.limits', primary: { usedPercent: 12, resetsAt: null }, secondary: null }, NOW);
  assert.deepEqual(limits.result(), [
    { label: 'A · 次窗口', usedPct: 0, resetAt: null },
  ]);
});

it('FR-USE-04 忽略不合法的窗口和时间，合法超限值截至 100%，不足一小时显示分钟', () => {
  const limits = new LimitWindows();
  limits.add('C', NOW + 1, snapshot(90), NOW);
  limits.add('A', NOW, { type: 'usage.limits',
    primary: { usedPercent: NaN, resetsAt: FIRST },
    secondary: { usedPercent: 130, resetsAt: SECOND, windowDurationMins: 30 } }, NOW);
  limits.add('B', NOW, { type: 'usage.limits', primary: { usedPercent: -5, resetsAt: FIRST }, secondary: null }, NOW);
  limits.add('C', NOW, { type: 'rate.limited', resetAt: Number.MAX_SAFE_INTEGER }, NOW);
  assert.deepEqual(limits.result(), [{ label: 'A · 30m', usedPct: 100, resetAt: SECOND }]);
});
