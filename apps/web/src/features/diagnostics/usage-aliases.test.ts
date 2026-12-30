import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { UsageRow } from '../../lib/transport.ts';
import { conflicts, groupUsage, parseAlias, readAliases } from './usage-aliases.ts';
import { usageTotals } from './usage.ts';

const rule = { provider: 'agent', instance: '', preview: 'alpha-preview', release: 'alpha' };
const preview: UsageRow = { provider: 'agent', label: 'agent', model: 'alpha-preview', inputTokens: 100, outputTokens: 20,
  cachedTokens: 50, cacheWriteTokens: 12, cacheWrite1hTokens: 5, estCostUsd: null, contextUsedPct: 25, priceSource: 'unknown' };
const release: UsageRow = { ...preview, model: 'alpha', inputTokens: 300, outputTokens: 5,
  cachedTokens: 100, cacheWriteTokens: 30, cacheWrite1hTokens: 20, estCostUsd: 0.45, contextUsedPct: 81, priceSource: 'custom' };

it('FR-USE-05 默认保留各模型，取消合并后原始价格、上下文与顺序均保留', () => {
  const rows = [Object.freeze(preview), Object.freeze(release)];
  const separate = groupUsage(rows, []);
  assert.deepEqual(separate.map(g => g.original), rows);
  const merged = groupUsage(rows, [rule]);
  assert.equal(merged.length, 1);
  const group = merged[0]!;
  assert.equal(group.model, 'alpha');
  assert.equal(group.original, undefined);
  assert.deepEqual(group.members, rows);
  assert.equal(group.input, 400);
  assert.equal(group.output, 25);
  assert.equal(group.cachedTokens, 150);
  assert.equal(group.cacheWriteTokens, 42);
  assert.equal(group.cacheWrite1hTokens, 25);
  assert.equal(group.unpriced, 1);
  assert.equal(group.cost, 0.45);
  assert.deepEqual(groupUsage(rows, []), separate);
});

it('FR-USE-05 正式版未出现时预览版仍可溯源，多个预览版各自计价，保留零单价', () => {
  const [single] = groupUsage([preview], [rule]);
  assert.equal(single?.model, 'alpha');
  assert.deepEqual(single?.members, [preview]);
  assert.equal(single?.cost, null);
  assert.equal(single?.original, undefined);
  const second = { ...preview, model: 'alpha-beta', estCostUsd: 0 };
  const rows = [release, preview, second];
  const [group] = groupUsage(rows, [rule, { ...rule, preview: second.model }]);
  assert.deepEqual(group?.members, rows);
  assert.equal(group?.unpriced, 1);
  assert.equal(group?.cost, usageTotals(rows).cost);
});

it('FR-USE-05 按提供方、实例与完整标识隔离，旧主机缺少提供方标识时不推测', () => {
  const work = { ...preview, label: 'agent · work' };
  const rows = [work, { ...release, label: work.label }, preview, release, { ...preview, model: 'alpha-preview-2' },
    { ...preview, provider: 'other' }, { ...preview, provider: undefined }];
  const groups = groupUsage(rows, [{ ...rule, instance: 'work' }]);
  assert.equal(groups.length, rows.length - 1);
  assert.deepEqual(groups[0]?.members, rows.slice(0, 2));
  assert.deepEqual(groups.slice(1).map(g => g.original), rows.slice(2));
  assert.deepEqual(groupUsage([preview, preview], []).map(g => g.original), [preview, preview]);
});

it('FR-USE-05 拒绝同名、无效、循环或歧义映射，允许跨实例独立设置', () => {
  assert.deepEqual(parseAlias({ ...rule, provider: ' agent ', preview: ' alpha-preview ' }), rule);
  for (const value of [null, 2, { ...rule, instance: [] }, { ...rule, preview: 'unknown' }, { ...rule, release: rule.preview },
    { ...rule, provider: 'sk-private' }, { ...rule, release: '/path' }, { ...rule, instance: 'http://addr' }]) {
    assert.equal(parseAlias(value), null);
  }
  assert.ok(conflicts([rule], { ...rule, release: 'other' }));
  assert.ok(conflicts([rule], { ...rule, preview: 'other', release: rule.preview }));
  assert.ok(conflicts([rule], { ...rule, preview: rule.release, release: 'other' }));
  assert.equal(conflicts([rule], { ...rule, instance: 'work' }), false);
  assert.equal(conflicts([rule], { ...rule, preview: 'another' }), false);
});

it('FR-USE-05 只还原主动设置的映射字段，损坏的存储、重复和无效项不会影响原始统计', () => {
  for (const value of [null, '{', '0', 'false', '{}']) assert.deepEqual(readAliases(value), []);
  const rows = [{ ...rule, ...preview, file: '/private' }, null, rule, { ...rule, release: 'ignored' }];
  assert.deepEqual(readAliases(JSON.stringify(rows)), [rule]);
  assert.equal(readAliases(JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ ...rule, preview: 'p' + i })))).length, 256);
});
