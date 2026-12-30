import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayApprovalCommand } from './command-display.ts';

test('FR-INB-03 完整命令行原样展示，参数列表保留空格和空参数', () => {
  assert.equal(displayApprovalCommand(null), null);
  assert.equal(displayApprovalCommand(undefined), null);
  assert.equal(displayApprovalCommand([]), null);
  assert.equal(displayApprovalCommand(['npm test -- --name "两个 字"']), 'npm test -- --name "两个 字"');
  assert.equal(displayApprovalCommand(['npm', 'test']), 'npm test');
  assert.equal(displayApprovalCommand(['npm', 'test', '--', '--name', '中文 示例', '']), "npm test -- --name '中文 示例' ''");
  assert.notEqual(displayApprovalCommand(['test', 'a b']), displayApprovalCommand(['test', 'a', 'b']));
});
