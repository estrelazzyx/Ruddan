import assert from 'node:assert/strict';
import { it } from 'node:test';
import { retentionEdit, usagePeriod, validRetention } from './usage-period.ts';

it('FR-USE-06 旧主机或缺失保留期时仅给原有三个周期，默认 30 天', () => {
  for (const value of [undefined, NaN, -1, 0, Infinity, 1.2, 366]) {
    assert.equal(validRetention(value), false);
    assert.deepEqual(usagePeriod(30, value), { ranges: [7, 30, 90], days: 30 });
    assert.deepEqual(usagePeriod('full', value), { ranges: [7, 30, 90], days: 30 });
  }
  assert.equal(validRetention('92'), false);
});

it('FR-USE-06 当前保留天数限制所有周期，包含完整周期且不会重复', () => {
  assert.deepEqual(usagePeriod(30, 92), { ranges: [7, 30, 90, 92], days: 30 });
  assert.deepEqual(usagePeriod('full', 365), { ranges: [7, 30, 90, 365], days: 365 });
  assert.deepEqual(usagePeriod(90, 30), { ranges: [7, 30], days: 30 });
  assert.deepEqual(usagePeriod(30, 12), { ranges: [7, 12], days: 12 });
  assert.deepEqual(usagePeriod(7, 1), { ranges: [1], days: 1 });
  for (let n = 1; n <= 365; n++) {
    for (const selection of [7, 30, 90, 'full'] as const) {
      const { ranges, days } = usagePeriod(selection, n);
      assert.equal(ranges.at(-1), n);
      assert.equal(new Set(ranges).size, ranges.length);
      assert.ok(ranges.every(d => d <= n) && ranges.includes(days));
      assert.equal(days, selection === 'full' ? n : Math.min(n, selection));
    }
  }
});

it('FR-USE-06 缩短前必须确认，延长无需确认，无变化或非整数不能提交', () => {
  assert.deepEqual(retentionEdit(92, '1', false), { days: 1, shorter: true, canSave: false });
  assert.deepEqual(retentionEdit(92, '1', true), { days: 1, shorter: true, canSave: true });
  assert.deepEqual(retentionEdit(92, '365', false), { days: 365, shorter: false, canSave: true });
  assert.equal(retentionEdit(92, '92', true).canSave, false);
  for (const value of ['', '0', '-2', '366', '1.5', '10e1', 'NaN', ' 7', '3d']) {
    assert.deepEqual(retentionEdit(92, value, true), { days: null, shorter: false, canSave: false });
  }
});
