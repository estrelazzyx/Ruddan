import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { buildClaudeCommand } from './driver.ts';
import { ClaudeSession } from './session.ts';

function stream(partialMessages: boolean) {
  const events: ProviderEvent[] = [];
  const session = new ClaudeSession({ sink: { write() {} }, partialMessages, emit: event => events.push(event) });
  session.write('hello');
  const delta = (event: object, parent?: string) => session.handleFrame({ type: 'stream_event', event, parent_tool_use_id: parent });
  function begin(id: string) {
    delta({ type: 'message_start', message: { id, role: 'assistant', type: 'message' } });
    delta({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  }
  const text = (text: string, index = 0, parent?: string) => delta({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, parent);
  const full = (id: string, text: string) => session.handleFrame({ type: 'assistant',
    message: { id, model: 'claude', content: [{ type: 'text', text }] } });
  const shown = () => events.filter(e => e.type === 'text.delta').map(e => e.text);
  return { events, session, delta, begin, text, full, shown };
}

it('FR-PRV-14 只为明确支持的程序开启文字流，保持人工审批通道', () => {
  const input = { threadId: 'test', cwd: '/tmp', command: ['/demo/claude'] };
  const flag = '--include-partial-messages';
  assert.ok(!buildClaudeCommand(input, 'supervised', null).includes(flag));
  for (const command of [input.command, [...input.command, flag]]) {
    const args = buildClaudeCommand({ ...input, command, supportedFlags: [flag] }, 'supervised', null);
    assert.equal(args.filter(a => a === flag).length, 1);
    assert.equal(args[args.indexOf('--permission-prompt-tool') + 1], 'stdio');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  }
});

it('FR-PRV-04 流式文字只展示一次，补齐断在最后一段的消息，旧版本只读完整帧', () => {
  for (const partial of [true, false]) {
    const f = stream(partial);
    f.begin('a');
    f.text('第一');
    f.text('句话');
    assert.deepEqual(f.shown(), partial ? ['第一', '句话'] : []);
    f.full('a', '第一句话');
    f.begin('b');
    f.text('第二');
    f.full('b', '第二句话');
    assert.equal(f.shown().join(''), '第一句话第二句话');
    f.full('c', '第二句话');
    assert.equal(f.shown().join(''), '第一句话第二句话第二句话');
  }
});

it('FR-PRV-06 子智能体片段、思考、工具参数及未开始的内容块不进入线程，工具仍由完整帧报告', () => {
  const f = stream(true);
  f.text('unexpected');
  f.begin('main');
  f.text('child', 0, 'tool');
  f.delta({ type: 'content_block_start', index: 1, content_block: { type: 'thinking' } });
  f.text('private', 1);
  f.delta({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"internal":1}' } });
  f.text('保留');
  f.delta({ type: 'content_block_stop', index: 0 });
  f.text('已结束');
  f.session.handleFrame({ type: 'assistant', message: { id: 'main', content: [
    { type: 'text', text: '保留' }, { type: 'tool_use', id: 'call', name: 'Read', input: {} },
  ] } });
  assert.deepEqual(f.shown(), ['保留']);
  assert.equal(f.events.filter(e => e.type === 'tool.call').length, 1);
  assert.ok(!JSON.stringify(f.events).includes('internal'));
});
