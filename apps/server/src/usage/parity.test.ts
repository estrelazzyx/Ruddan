import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { HistoryUsage } from './history.ts';
import { compareUsage } from './parity.ts';

const A = '01947239-1de8-7d18-8000-111111111111';
const B = '01947239-1de8-7d18-8000-222222222222';
const C = '01947239-1de8-7d18-8000-333333333333';
const AT = Date.UTC(2026, 11, 20, 12);
const model = 'gpt-5.4';

function row(inputTokens: number, outputTokens = 10, changes: Partial<HistoryUsage> = {}): HistoryUsage {
  return { sessionId: A, model, at: AT, inputTokens, outputTokens, ...changes };
}

it('FR-USE-09 输入和输出恰好 5% 时不告警，少报的一列不抵消另一列超出阈值的偏差', () => {
  assert.deepEqual(compareUsage('codex', [row(105, 21)], [row(100, 20)]), []);
  assert.deepEqual(compareUsage('codex', [row(106, 1)], [row(100, 20)]), [
    { provider: 'codex', model, metric: 'input', marinaTokens: 106, historyTokens: 100 },
  ]);
  assert.deepEqual(compareUsage('codex', [row(1, 20)], [row(100, 19)]), [
    { provider: 'codex', model, metric: 'output', marinaTokens: 20, historyTokens: 19 },
  ]);
  assert.deepEqual(compareUsage('codex', [row(1, 1)], [row(100, 20)]), []);
});

it('FR-USE-09 以会话模型总量判定，输入已包括缓存。两列可同时告警，CLI 为零也不遗漏', () => {
  const model = 'claude-sonnet-4-6';
  const usage = { model, cachedTokens: 25, cacheWriteTokens: 15, cacheWrite1hTokens: 10 };
  const history = [row(100, 0, { model }), row(100, 0, { model, at: AT + 1000 })];
  const first = row(110, 0, usage);
  assert.deepEqual(compareUsage('claude', [first, row(100, 0, { ...usage, at: AT + 1000 })], history), []);
  assert.deepEqual(compareUsage('claude', [first, row(101, 3, { ...usage, at: AT + 1000 })], history), [
    { provider: 'claude', model, metric: 'output', marinaTokens: 3, historyTokens: 0 },
    { provider: 'claude', model, metric: 'input', marinaTokens: 211, historyTokens: 200 },
  ]);
});

it('FR-USE-09 UUID 忽略大小写，排序后逐项相差恰好两分钟仍可比，保持调用方输入顺序', () => {
  const input = [row(250, 10, { at: AT + 600_000, sessionId: A.toUpperCase() }), row(125, 10)];
  const history = [row(100, 10, { at: AT - 120_000 }), row(200, 10, { at: AT + 720_000 })];
  const before = structuredClone({ input, history });
  assert.deepEqual(compareUsage('codex', input, history), [
    { provider: 'codex', model, metric: 'input', marinaTokens: 375, historyTokens: 300 },
  ]);
  assert.deepEqual({ input, history }, before);
});

it('FR-USE-09 同组数量不等、缺失一方或只有中间一条错开超过两分钟，整组跳过', () => {
  const input = [row(200), row(200, 10, { at: AT + 300_000 }), row(200, 10, { at: AT + 600_000 })];
  const history = [row(100), row(100, 10, { at: AT + 420_001 }), row(100, 10, { at: AT + 600_000 })];
  assert.deepEqual(compareUsage('codex', input, history), []);
  assert.deepEqual(compareUsage('codex', input, [row(100)]), []);
  assert.deepEqual(compareUsage('codex', [row(200)], history), []);
  assert.deepEqual(compareUsage('codex', [], history), []);
  assert.deepEqual(compareUsage('codex', input, []), []);
});

it('FR-USE-09 不把同一时刻、不同 UUID 或模型的用量误配。未知、路径、标识样式的型号不外传', () => {
  assert.deepEqual(compareUsage('codex', [row(200)], [row(100, 10, { sessionId: B })]), []);
  assert.deepEqual(compareUsage('codex', [row(200)], [row(100, 10, { model: model + '-preview' })]), []);
  for (const key of [
    { sessionId: undefined }, { sessionId: 'short' }, { sessionId: '../session' },
    ...['unknown', '', 'UNKNOWN', '/tmp/home', 'user/session', 'file:///tmp', A, 'gpt-' + B, 'sk-test'].map(model => ({ model })),
  ]) assert.deepEqual(compareUsage('codex', [row(200, 10, key)], [row(100, 10, key)]), []);
});

it('FR-USE-09 任一端含非法时间、非法数量或不成立的缓存子集，都不能比较这一组的其余样本', () => {
  for (const changes of [
    { at: -1 }, { at: NaN }, { at: 8_640_000_000_000_001 },
    { inputTokens: -1 }, { inputTokens: Number.MAX_SAFE_INTEGER + 1 }, { outputTokens: 0.3 },
    { inputTokens: 10_000_000_001 }, { outputTokens: Infinity }, { cachedTokens: -1 },
    { cachedTokens: 98, cacheWriteTokens: 3 }, { cacheWrite1hTokens: 3, cacheWriteTokens: 2 },
  ]) {
    const bad = row(100, 10, changes);
    assert.deepEqual(compareUsage('codex', [row(999), bad], [row(100), row(100)]), []);
    assert.deepEqual(compareUsage('codex', [row(999), row(100)], [row(100), bad]), []);
  }
});

it('FR-USE-09 跨会话不抵消。同一模型各列单独取最大相对偏差，会话标识和时间不进入告警', () => {
  const input = [row(130, 5), row(1200, 150, { sessionId: B }), row(1, 1, { sessionId: C })];
  const history = [row(100, 10), row(1000, 100, { sessionId: B }), row(9999, 9999, { sessionId: C })];
  assert.deepEqual(compareUsage('codex', input, history), [
    { provider: 'codex', model, metric: 'output', marinaTokens: 150, historyTokens: 100 },
    { provider: 'codex', model, metric: 'input', marinaTokens: 130, historyTokens: 100 },
  ]);
});

it('FR-USE-09 比例相同优先多出令牌更多的会话，选择与传入顺序无关', () => {
  const input = [row(150, 5), row(300, 20, { sessionId: B })];
  const history = [row(100, 0), row(200, 0, { sessionId: B })];
  const expected = [
    { provider: 'codex', model, metric: 'output', marinaTokens: 20, historyTokens: 0 },
    { provider: 'codex', model, metric: 'input', marinaTokens: 300, historyTokens: 200 },
  ];
  assert.deepEqual(compareUsage('codex', input, history), expected);
  assert.deepEqual(compareUsage('codex', input.reverse(), history.reverse()), expected);
});

it('FR-USE-09 同一会话的不同模型分别比较，按严重程度取十项，不在遍历时提前截断', () => {
  const input = Array.from({ length: 15 }, (_, i) => row(106 + i, 10, { model: 'gpt-test-' + i }));
  const history = input.map(r => ({ ...r, inputTokens: 100 }));
  const alerts = compareUsage('codex', input, history);
  assert.equal(alerts.length, 10);
  assert.deepEqual(alerts.map(a => a.marinaTokens), [120, 119, 118, 117, 116, 115, 114, 113, 112, 111]);
  assert.equal(alerts[0]!.model, 'gpt-test-14');
});
