import assert from 'node:assert/strict';
import { test } from 'node:test';
import { joinAssignment } from './assignment.ts';

test('子任务接收多行文字，先保留已有内容，不重复追加同一段', () => {
  const first = '先确认哪个测试失败';
  const next = '然后核对\n\n  补充材料';
  assert.equal(joinAssignment('', next), next);
  assert.equal(joinAssignment(first, '  '), first);
  assert.equal(joinAssignment(first, first), first);
  const merged = joinAssignment(first, next);
  assert.equal(merged, first + '\n\n' + next);
  assert.equal(joinAssignment(merged, next), merged);
  assert.equal(joinAssignment('先确认哪个测试失败', '失败'), first + '\n\n失败');
});
