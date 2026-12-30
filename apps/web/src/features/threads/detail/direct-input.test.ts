import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listenForDirectText } from './direct-input.ts';

function fixture() {
  const area = new EventTarget();
  const sent: string[] = [];
  const dispose = listenForDirectText(area, value => sent.push(value));
  const event = (type: string) => area.dispatchEvent(new Event(type));
  const text = (data: string, inputType = 'insertText', isComposing = false) => {
    area.dispatchEvent(Object.assign(new Event('input'), { data, inputType, isComposing }));
  };
  return { sent, dispose, event, text };
}

test('FR-TRM-04 远程手机直接输入中文、空格和表情，按原顺序交给终端，关闭后不再转交', () => {
  const f = fixture();
  f.text('手机');
  f.text(' 跨端 👋');
  f.text('');
  f.text('删除', 'deleteContentBackward');
  f.dispose();
  f.text('关闭后');
  assert.deepEqual(f.sent, ['手机', ' 跨端 👋']);
});

test('FR-TRM-04 屏幕阅读器模式下按键、粘贴和输入法不再经直接输入重复发送', async () => {
  const f = fixture();
  for (const key of ['keydown', 'keypress', 'paste']) {
    f.event(key);
    f.text('a');
    await delay(1);
  }
  f.text('来自粘贴', 'insertFromPaste');
  f.text('输入中', 'insertText', true);
  f.event('compositionstart');
  await delay(1);
  f.text('临时拼音');
  f.event('compositionend');
  f.text('中文');
  await delay(1);
  f.text('下一段');
  f.dispose();
  assert.deepEqual(f.sent, ['下一段']);
});
