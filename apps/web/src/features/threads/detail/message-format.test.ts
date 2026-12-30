import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineParts, messageParts } from './message-format.ts';

test('普通消息和大段终端日志保留原文，不逐行重排', () => {
  for (const text of ['', '第一段\n\n第二段', '中文行内 # 文字', '¥4*3', '* a\n'.repeat(4200), '**'.repeat(64000)]) {
    assert.equal(messageParts(text), null);
  }
});

test('标题、引用、列表、行内代码和加粗保持原来的阅读顺序', () => {
  assert.deepEqual(messageParts('## 改动\n\n更新 **布局**。\n- 一\n- 二\n\n4. 四\n5. 五\n> 说明\n正文'), [
    { kind: 'heading', level: 2, text: '改动' }, { kind: 'paragraph', text: '更新 **布局**。' },
    { kind: 'list', start: undefined, items: ['一', '二'] }, { kind: 'list', start: 4, items: ['四', '五'] },
    { kind: 'quote', text: '说明' }, { kind: 'paragraph', text: '正文' },
  ]);
  assert.deepEqual(inlineParts('先看 `**原样**`，再看 **结果**。'), [
    { kind: 'text', text: '先看 ' }, { kind: 'code', text: '**原样**' }, { kind: 'text', text: '，再看 ' },
    { kind: 'strong', text: '结果' }, { kind: 'text', text: '。' },
  ]);
});

test('流式代码围栏允许未闭合、长围栏、空行和 HTML 原文', () => {
  const code = 'const element = "<button>文字</button>";\n\n  **bold**\n```';
  const text = '````ts file=Demo.ts\n' + code;
  const part = { kind: 'code', language: 'ts', text: code };
  assert.deepEqual(messageParts(text), [part]);
  assert.deepEqual(messageParts(text + '\n````\n后面'), [part, { kind: 'paragraph', text: '后面' }]);
  assert.deepEqual(messageParts('~~~\r\none\r\n  two\r\n~~~'), [{ kind: 'code', language: '', text: 'one\n  two' }]);
  assert.deepEqual(inlineParts('<b>无需渲染</b>'), [{ kind: 'text', text: '<b>无需渲染</b>' }]);
});
