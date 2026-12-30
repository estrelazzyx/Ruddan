import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearMention, mentionRange } from './mentions.ts';

test('FR-THR-05 @ 选择模型或线程时，只处理光标前的独立标记，保留多行草稿', () => {
  for (const value of ['test@demo.dev', 'path/@abc', '@@', '＠foo@bar', '@和 ', 'start@', 'tag @item\n']) {
    assert.equal(mentionRange(value, value.length), null);
  }
  assert.equal(mentionRange('@test', 1, 3), null);
  const start = '单独核对🧭\n';
  const marker = '＠回归';
  const text = start + marker + '，请继续。';
  const range = mentionRange(text, start.length + marker.length);
  assert.equal(range?.query, '回归');
  assert.deepEqual(clearMention(text, range), { value: start + '，请继续。', cursor: start.length });
  assert.equal(mentionRange('@gpt-6.2-sol', 12)?.query, 'gpt-6.2-sol');
  assert.equal(mentionRange('下一步，@', 5)?.query, '');
  assert.equal(mentionRange('@' + 'a'.repeat(201), 202), null);
});
