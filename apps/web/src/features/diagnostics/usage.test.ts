import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { UsageSettings, UsageSummary } from '../../lib/transport.ts';
import { dollars, limitLabel, matchesSource, parsePrice, priceFields, selectedSource, usageTotals } from './usage.ts';

it('FR-USE-02 主机授权和主动选择历史缺一不可，撤销后回到 Ruddan', () => {
  const access: UsageSettings = { history: { codex: null, claude: null }, prices: [] };
  assert.equal(selectedSource('history', null), 'marina');
  assert.equal(selectedSource('history', access), 'marina');
  access.history.claude = false;
  assert.equal(selectedSource('history', access), 'marina');
  access.history.codex = true;
  assert.equal(selectedSource('marina', access), 'marina');
  assert.equal(selectedSource('history', access), 'history');
  access.history.codex = false;
  assert.equal(selectedSource('history', access), 'marina');
});

it('FR-USE-02 历史响应不能放在 Ruddan 页，旧版和演示数据仅可放在默认页', () => {
  const example: UsageSummary = { byProvider: [], limits: [] };
  assert.equal(matchesSource(example, 'marina'), true);
  assert.equal(matchesSource(example, 'history'), false);
  assert.equal(matchesSource({ ...example, source: 'history' }, 'marina'), false);
  assert.equal(matchesSource({ ...example, source: 'history' }, 'history'), true);
  assert.equal(matchesSource({ ...example, source: 'marina' }, 'history'), false);
  assert.equal(matchesSource({ ...example, scans: [{ provider: 'codex', files: 2, skipped: 0, truncated: false, missing: false }] }, 'marina'), false);
});

it('FR-USE-01 估算只合计有价格的行，保留零价，缓存读写不重复计入', () => {
  const free = { label: 'agent', model: 'free', inputTokens: 100, outputTokens: 5, cachedTokens: 42, cacheWriteTokens: 10, estCostUsd: 0 };
  const unknown = { ...free, model: 'unknown', estCostUsd: null };
  const paid = { ...free, model: 'paid', estCostUsd: 1.234 };
  assert.deepEqual(usageTotals([free, unknown, paid]), { input: 300, output: 15, cost: 1.234, unpriced: 1 });
  assert.equal(usageTotals([free]).cost, 0);
  assert.equal(usageTotals([unknown]).cost, null);
  assert.equal(dollars(null, 'zh-CN'), '未定价');
  assert.equal(dollars(null, 'en'), 'Unpriced');
  assert.equal(dollars(0, 'en'), '$0.00');
  assert.equal(dollars(0.000004, 'en'), '< $0.01');
});

it('FR-USE-05 单价保留空白与显式零的区别，编辑后可往返', () => {
  const defaults = priceFields('provider.id-1', 'Company/Test:beta+v2');
  assert.equal(parsePrice(defaults), null);
  const price = parsePrice({ ...defaults, input: '0', output: '12.125', cached: '0', cacheWrite: ' ' });
  assert.deepEqual(price, { provider: defaults.provider, model: defaults.model, input: 0, output: 12.125, cached: 0 });
  assert.ok(price);
  assert.equal(priceFields(defaults.provider, defaults.model, price).cacheWrite, '');
  assert.deepEqual(parsePrice(priceFields(defaults.provider, defaults.model, price)), price);
  assert.equal(parsePrice({ ...defaults, input: '.25', output: '1000000' })?.input, .25);
});

it('FR-USE-05 无效提供方、模型、金额与可选缓存价格均不能提交', () => {
  const base = { ...priceFields('agent', 'model'), input: '1', output: '2' };
  for (const provider of ['', 'unknown', 'sk-test', 'Name', '.name', 'foo/bar', 'foo bar', 'x'.repeat(65)]) {
    assert.equal(parsePrice({ ...base, provider }), null);
  }
  for (const model of ['', 'unknown', '/path', 'a b', '?query', 'http://example', 'nested/../key', 'sk-demo', 'x'.repeat(129)]) assert.equal(parsePrice({ ...base, model }), null);
  for (const value of ['-1', '1e9', '1e-999', 'Infinity', '1.2.3', '0x10', '1,5', '1000000.01']) {
    for (const key of ['input', 'output', 'cached', 'cacheWrite']) assert.equal(parsePrice({ ...base, [key]: value }), null);
  }
});

it('FR-USE-04 额度说明按界面语言显示，保留各实例名称', () => {
  assert.equal(limitLabel('主窗口 · 次窗口', 'en'), '主窗口 · Secondary window');
  assert.equal(limitLabel('Codex · 主窗口', 'zh-CN'), 'Codex · 主窗口');
  assert.equal(limitLabel('Claude Code · 5 小时窗口', 'en'), 'Claude Code · 5h window');
  assert.equal(limitLabel('Codex · 每周', 'en'), 'Codex · Weekly');
  assert.equal(limitLabel('Work · 7d', 'en'), 'Work · 7d');
});
