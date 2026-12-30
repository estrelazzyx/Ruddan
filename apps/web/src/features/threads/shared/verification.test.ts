import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkState } from './verification.ts';

test('DP-8 相同的验证原因在列表、收件箱和线程使用同一种提示；旧版主机也可显示', () => {
  for (const [reason, label, tone] of [
    ['passed', '验证通过', 'success'], ['running', '正在验证', 'accent'], ['failed', '验证失败', 'danger'],
    ['expired', '验证已过期', 'warning'], ['missing', '无验证证据', 'warning'], ['skipped', '验证已跳过', 'warning'],
  ]) {
    const result = checkState('verify:' + reason, false)!;
    assert.equal(result.label, label);
    assert.equal(result.tone, tone);
    assert.equal(checkState('verify:' + reason, true)?.tone, tone);
  }
  for (const reason of [null, 'turn:completed', 'running', 'verify:unknown', 'verify:constructor']) {
    assert.equal(checkState(reason, true), null);
  }
});
