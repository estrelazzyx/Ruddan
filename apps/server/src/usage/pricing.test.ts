import assert from 'node:assert/strict';
import { it } from 'node:test';
import { modelName, UsageTotals } from './pricing.ts';

function cost(actual: number | null, expected: number) {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `估算为 ${actual}，预期 ${expected}`);
}

it('FR-USE-01 输入已包含缓存，Codex 和 Claude 各按普通输入、缓存读取、缓存写入、输出独立计价', () => {
  const totals = new UsageTotals([]);
  totals.add('codex', 'codex', 'gpt-5.4', { inputTokens: 147_000, outputTokens: 10_587, cachedTokens: 45_000 });
  totals.add('claude', 'claude', 'claude-sonnet-4-6',
    { inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 20_000, cacheWriteTokens: 30_000 });
  const [first, second] = totals.result();
  assert.ok(first && second);
  assert.equal(first.priceSource, 'builtin');
  assert.equal(first.inputTokens, 147_000);
  assert.equal(first.cachedTokens, 45_000);
  assert.equal(first.cacheWriteTokens, 0);
  cost(first.estCostUsd, 0.425055);
  assert.equal(second.priceSource, 'builtin');
  assert.equal(second.inputTokens, 100_000);
  assert.equal(second.cachedTokens, 20_000);
  assert.equal(second.cacheWriteTokens, 30_000);
  cost(second.estCostUsd, 0.4185);
});

it('FR-USE-01 Claude 一小时写入是总写入的子集，五分钟和一小时分别计价并只累加一次', () => {
  const totals = new UsageTotals([]);
  // 普通输入 50k、读 20k、短写 20k、长写 10k、输出 10k 分别为 $0.15、0.006、0.075、0.06、0.15。
  totals.add('claude', 'A', 'claude-sonnet-4-6', {
    inputTokens: 100_000, outputTokens: 10_000, cachedTokens: 20_000, cacheWriteTokens: 30_000, cacheWrite1hTokens: 10_000,
  });
  cost(totals.result()[0]!.estCostUsd, 0.441);
  totals.add('claude', 'A', 'claude-sonnet-4-6',
    { inputTokens: 20_000, outputTokens: 0, cacheWriteTokens: 20_000, cacheWrite1hTokens: 20_000 });
  const row = totals.result()[0]!;
  cost(row.estCostUsd, 0.561);
  assert.equal(row.inputTokens, 120_000);
  assert.equal(row.cacheWriteTokens, 50_000);
  assert.equal(row.cacheWrite1hTokens, 30_000);
  assert.equal(totals.truncated, false);
});

it('FR-USE-05 一小时缓存也是自定义写入价，省略写入价时使用自定义普通输入价', () => {
  const totals = new UsageTotals([
    { provider: 'claude', model: 'claude-sonnet-4-6', input: 3, output: 2, cacheWrite: 1 },
    { provider: 'claude', model: 'claude-haiku-4-5', input: 2, output: 3 },
  ]);
  const sample = { inputTokens: 100_000, outputTokens: 0, cacheWriteTokens: 80_000, cacheWrite1hTokens: 70_000 };
  totals.add('claude', 'A', 'claude-sonnet-4-6', sample);
  totals.add('claude', 'A', 'claude-haiku-4-5', sample);
  const rows = new Map(totals.result().map(row => [row.model, row]));
  cost(rows.get('claude-sonnet-4-6')!.estCostUsd, 0.14);
  cost(rows.get('claude-haiku-4-5')!.estCostUsd, 0.2);
});

it('FR-USE-01 单次输入恰好达到长上下文门槛时不加价，两次短请求的总量不会触发加价', () => {
  const totals = new UsageTotals([]);
  for (let i = 0; i < 2; i++) {
    totals.add('codex', 'codex', 'gpt-5.4', { inputTokens: 272_000, outputTokens: 1000, cachedTokens: 100_000 });
  }
  const [row] = totals.result();
  assert.ok(row);
  assert.equal(row.inputTokens, 544_000);
  assert.equal(row.outputTokens, 2000);
  assert.equal(row.cachedTokens, 200_000);
  cost(row.estCostUsd, 0.94);
});

it('FR-USE-01 超出门槛一个令牌就按长上下文计价，输入含缓存，只有明确支持的模型加价', () => {
  const totals = new UsageTotals([]);
  totals.add('codex', 'codex', 'gpt-5.4', { inputTokens: 272_001, outputTokens: 1000, cachedTokens: 100_000 });
  totals.add('codex', 'codex', 'gpt-6.3-astra',
    { inputTokens: 300_000, outputTokens: 1000, cachedTokens: 100_000, cacheWriteTokens: 100_000 });
  totals.add('codex', 'codex', 'gpt-5.4-mini', { inputTokens: 300_000, outputTokens: 1000 });
  const rows = new Map(totals.result().map(row => [row.model, row]));
  cost(rows.get('gpt-5.4')!.estCostUsd, 0.932505);
  cost(rows.get('gpt-6.3-astra')!.estCostUsd, 3.74);
  cost(rows.get('gpt-5.4-mini')!.estCostUsd, 0.2295);
});

it('FR-USE-01 保留日期版原名，使用对应内置价。私有后缀、其他提供方和缺失模型保留用量且费用未知', () => {
  const totals = new UsageTotals([]);
  for (const [provider, model] of [
    ['codex', 'gpt-5.2-2025-12-11'], ['claude', 'claude-sonnet-4-5-20250929'],
    ['codex', 'gpt-5.2-internal'], ['other', 'gpt-5.2'], ['claude', 'unknown'],
  ] as const) totals.add(provider, provider, model, { inputTokens: 100_000, outputTokens: 0 });
  const rows = new Map(totals.result().map(row => [row.model, row]));
  assert.equal(rows.size, 5);
  cost(rows.get('gpt-5.2-2025-12-11')!.estCostUsd, 0.175);
  cost(rows.get('claude-sonnet-4-5-20250929')!.estCostUsd, 0.3);
  for (const name of ['gpt-5.2-internal', 'gpt-5.2', 'unknown']) {
    const row = rows.get(name)!;
    assert.equal(row.inputTokens, 100_000);
    assert.equal(row.priceSource, 'unknown');
    assert.equal(row.estCostUsd, null);
  }
});

it('FR-USE-05 自定义单价覆盖同名内置价，省略缓存价时沿用自定义输入价，显式零价保留', () => {
  const totals = new UsageTotals([
    { provider: 'codex', model: 'gpt-5.4', input: 1, output: 4 },
    { provider: 'claude', model: 'claude-sonnet-4-6', input: 9, output: 0, cached: 0, cacheWrite: 0 },
    { provider: 'local', model: 'free', input: 0, output: 0 },
  ]);
  totals.add('codex', 'A', 'gpt-5.4', { inputTokens: 300_000, cachedTokens: 200_000, cacheWriteTokens: 50_000, outputTokens: 20_000 });
  totals.add('claude', 'B', 'claude-sonnet-4-6', { inputTokens: 100, cachedTokens: 60, cacheWriteTokens: 40, outputTokens: 200 });
  totals.add('local', 'C', 'free', { inputTokens: 20, outputTokens: 5 });
  const rows = totals.result();
  assert.ok(rows.every(row => row.priceSource === 'custom'));
  assert.deepEqual(rows.map(row => row.estCostUsd), [0.38, 0, 0]);
  assert.equal(totals.truncated, false);
});

it('FR-USE-01/05 相同展示名和型号跨提供方单独定价，同一提供方的多个实例各自汇总并按总量排序', () => {
  const totals = new UsageTotals([
    { provider: 'one', model: 'test', input: 1, output: 2 },
    { provider: 'two', model: 'test', input: 3, output: 4 },
  ]);
  totals.add('one', 'Team', 'test', { inputTokens: 0, outputTokens: 500_000 });
  totals.add('two', 'Team', 'test', { inputTokens: 1_000_000, outputTokens: 1_000_000 });
  totals.add('one', 'Team', 'test', { inputTokens: 1_000_000, outputTokens: 0 });
  totals.add('one', 'Home', 'test', { inputTokens: 0, outputTokens: 1_000_000 });
  assert.deepEqual(totals.result().map(r => [r.provider, r.label, r.inputTokens, r.outputTokens, r.estCostUsd]), [
    ['two', 'Team', 1_000_000, 1_000_000, 7],
    ['one', 'Team', 1_000_000, 500_000, 2],
    ['one', 'Home', 0, 1_000_000, 2],
  ]);
});

it('FR-USE-08 倒序汇总只取最近的有效上下文占比，保留零并约束范围', () => {
  const totals = new UsageTotals([]);
  for (const contextUsedPct of [null, NaN, 0, 65]) {
    totals.add('codex', 'A', 'gpt-5', { inputTokens: 1, outputTokens: 0, contextUsedPct });
  }
  totals.add('codex', 'B', 'gpt-5', { inputTokens: 2, outputTokens: 0, contextUsedPct: 107 });
  totals.add('codex', 'C', 'gpt-5', { inputTokens: 1, outputTokens: 0, contextUsedPct: -7 });
  assert.deepEqual(totals.result().map(row => row.contextUsedPct), [0, 100, 0]);
});

it('FR-USE-01 非法数字及超出输入的缓存总和标记为不完整，合法的全零样本安静忽略', () => {
  for (const invalid of [
    { inputTokens: -1 }, { inputTokens: Number.MAX_SAFE_INTEGER + 1 }, { inputTokens: 10_000_000_001 },
    { outputTokens: 0.5 }, { outputTokens: Infinity }, { cacheWriteTokens: NaN },
    { cachedTokens: -2 }, { cachedTokens: 8, cacheWriteTokens: 3 },
    { cacheWriteTokens: 2, cacheWrite1hTokens: 3 }, { cacheWrite1hTokens: -1 }, { cacheWrite1hTokens: Infinity },
  ]) {
    const totals = new UsageTotals([]);
    totals.add('codex', 'A', 'gpt-5', { inputTokens: 0, outputTokens: 0 });
    assert.deepEqual(totals.result(), []);
    assert.equal(totals.truncated, false);
    totals.add('codex', 'A', 'gpt-5', { inputTokens: 10, outputTokens: 1, ...invalid });
    assert.equal(totals.truncated, true);
    assert.deepEqual(totals.result(), []);
    totals.add('codex', 'A', 'gpt-5', { inputTokens: 10, outputTokens: 1, cachedTokens: 0, cacheWriteTokens: 0 });
    cost(totals.result()[0]!.estCostUsd, 0.0000225);
  }
});

it('FR-USE-01 达到分组上限后仍累计现有分组，拒绝新组并标记截断', () => {
  const totals = new UsageTotals([]);
  const sample = { inputTokens: 1, outputTokens: 1 };
  for (let n = 0; n < 512; n++) totals.add('codex', 'A', 'model-' + n, sample);
  assert.equal(totals.truncated, false);
  totals.add('codex', 'A', 'extra', sample);
  totals.add('codex', 'A', 'model-1', sample);
  const rows = totals.result();
  assert.equal(totals.truncated, true);
  assert.equal(rows.length, 512);
  assert.equal(rows.some(row => row.model === 'extra'), false);
  assert.equal(rows[0]!.model, 'model-1');
  assert.equal(rows[0]!.inputTokens, 2);
  assert.equal(rows[0]!.outputTokens, 2);
});

it('FR-USE-03 模型标签不接受路径穿越、绝对路径、地址、密钥样式、自由文本或过长输入', () => {
  for (const value of [null, 12, '', 'a'.repeat(129), '../demo', 'a/../demo', '/tmp/demo', 'https://example.invalid',
    'sk-synthetic', 'SK-synthetic', 'free text', 'model\nother']) assert.equal(modelName(value), 'unknown');
  assert.equal(modelName('org/demo-v2.1:beta+dev'), 'org/demo-v2.1:beta+dev');
});
