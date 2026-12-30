import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import {
  LineSplitter,
  buildAllowResponse,
  buildDenyResponse,
  buildInterruptRequest,
  buildUnsupportedResponse,
  buildUserMessage,
  parseFrame,
  summarizeToolUse,
  type InboundFrame,
} from './protocol.ts';
import { ClaudeSession } from './session.ts';

// 真实录制（Claude Code 2.1.322），每行一帧，顺序固定。
const RECORDED = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'recorded-2.1.322.ndjson');
const recorded = readFileSync(RECORDED, 'utf8')
  .split('\n')
  .filter((line) => line !== '')
  .map((line) => {
    const frame = parseFrame(line);
    if (frame === null) throw new Error('录制夹具里有不是 JSON 的行');
    return frame;
  });

function harness() {
  const events: ProviderEvent[] = [];
  const sent: string[] = [];
  const sessions: string[] = [];
  const session = new ClaudeSession({
    emit: (event) => {
      events.push(event);
      if (event.type === 'session.ready' && event.sessionId !== null) sessions.push(event.sessionId);
    },
    sink: {
      write: (line) => sent.push(line),
    },
  });
  return { session, events, sent, sessions };
}

const byType = (events: ProviderEvent[], type: ProviderEvent['type']): ProviderEvent[] => events.filter((event) => event.type === type);

describe('协议编解码：拿真实录制的帧过一遍（Claude Code 2.1.322）', () => {
  it('夹具有 8 帧，依次是 init、限流重试、助手文本、工具调用、工具结果、逐字增量、成功结果、出错结果', () => {
    assert.deepEqual(
      recorded.map((frame) => `${frame.type}/${frame.subtype ?? ''}`),
      [
        'system/init',
        'system/api_retry',
        'assistant/',
        'assistant/',
        'user/',
        'stream_event/',
        'result/success',
        'result/error_during_execution',
      ],
    );
  });

  it('init 给出会话标识；文本、工具调用与工具结果结构化转发，逐字增量不重复', () => {
    const h = harness();
    const [init, , assistantText, assistantToolUse, toolResult, streamDelta] = recorded;
    if (!init || !assistantText || !assistantToolUse || !toolResult || !streamDelta) throw new Error('夹具不全');

    h.session.handleLine(JSON.stringify(init));
    assert.deepEqual(h.sessions, [init.session_id]);
    assert.equal(h.session.sessionId, init.session_id);
    assert.deepEqual(h.events, [{ type: 'session.ready', sessionId: init.session_id }]);

    h.session.handleLine(JSON.stringify(assistantText));
    h.session.handleLine(JSON.stringify(assistantToolUse));
    h.session.handleLine(JSON.stringify(toolResult));
    h.session.handleLine(JSON.stringify(streamDelta));
    assert.deepEqual(h.events.filter((event) => event.type !== 'tool.result'), [
      { type: 'session.ready', sessionId: init.session_id },
      { type: 'text.delta', text: 'auto mode fixture written' },
      {
        type: 'tool.call',
        callId: 'toolu_01Ava4V88jxB18rLpkfqjgqx',
        name: 'Write',
        input: JSON.stringify({ file_path: '/tmp/t3-orchestrator-v2-claude-agent-sdk-record-claude_auto_mode_unavailable-1IUsJ6/auto-mode-fixture.txt', content: 'auto mode fixture' }),
        summary: 'Write /tmp/t3-orchestrator-v2-claude-agent-sdk-record-claude_auto_mode_unavailable-1IUsJ6/auto-mode-fixture.txt',
      },
    ]);
    const results = byType(h.events, 'tool.result');
    assert.equal(results.length, 1);
    const result = results[0];
    assert.ok(result?.type === 'tool.result');
    assert.equal(result.callId, 'toolu_01Ava4V88jxB18rLpkfqjgqx');
    assert.equal(result.ok, true);
    assert.match(result.outputPreview ?? '', /^File created successfully at:/);
  });

  it('成功的结果带用量并以完成结束；输入算上缓存的部分', () => {
    const h = harness();
    const result = recorded[6];
    if (result === undefined || result.usage === undefined) throw new Error('夹具不全');
    h.session.handleLine(JSON.stringify(result));
    const usage = result.usage;
    assert.deepEqual(byType(h.events, 'usage'), [
      {
        type: 'usage',
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens ?? 0,
        model: 'claude-sonnet-4-6',
        cacheWriteTokens: usage.cache_creation_input_tokens,
        cacheWrite1hTokens: 28625,
        cachedTokens: usage.cache_read_input_tokens,
      },
    ]);
    assert.ok((usage.cache_read_input_tokens ?? 0) > 0, '录制的用量里确实有缓存读取，求和不是空话');
    assert.deepEqual(byType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'completed' }]);
  });

  it('出错的结果带着提供方给的原因；被中断的回合算中断，不算出错', () => {
    const h = harness();
    const failed = recorded[7];
    if (failed === undefined) throw new Error('夹具不全');
    assert.equal(failed.terminal_reason, 'aborted_streaming');
    h.session.handleLine(JSON.stringify(failed));
    assert.deepEqual(byType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'interrupted' }], 'terminal_reason 以 abort 开头');

    const other = harness();
    other.session.handleLine(
      JSON.stringify({ ...failed, terminal_reason: 'error', errors: ['Error: something broke', ''] }),
    );
    assert.deepEqual(byType(other.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'error', message: 'Error: something broke' }]);
  });

  it('限流重试帧只归类、不带重置时间；没有进行中的回合时不报', () => {
    const h = harness();
    const retry = recorded[1];
    if (retry === undefined) throw new Error('夹具不全');
    h.session.handleLine(JSON.stringify(retry));
    assert.deepEqual(h.events, [], '没有发出去的消息，不算限流');

    h.session.write('hello');
    h.session.handleLine(JSON.stringify(retry));
    h.session.handleLine(JSON.stringify(retry));
    assert.deepEqual(byType(h.events, 'rateLimited'), [{ type: 'rateLimited', resetAt: null }], '同一个回合只报一次');
  });
});

describe('协议编解码：我们发出去的帧', () => {
  it('逐字正确', () => {
    assert.equal(buildUserMessage('你好'), '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"你好"}]}}\n');
    assert.equal(
      buildAllowResponse('req-1'),
      '{"type":"control_response","response":{"subtype":"success","request_id":"req-1","response":{"behavior":"allow"}}}\n',
    );
    assert.equal(
      buildAllowResponse('req-1', { q: ['方案 A'] }),
      '{"type":"control_response","response":{"subtype":"success","request_id":"req-1","response":{"behavior":"allow","updated_input":{"q":["方案 A"]}}}}\n',
    );
    assert.equal(
      buildDenyResponse('req-1', '别跑测试'),
      '{"type":"control_response","response":{"subtype":"success","request_id":"req-1","response":{"behavior":"deny","message":"别跑测试"}}}\n',
    );
    assert.equal(
      buildUnsupportedResponse('req-9', 'hook_callback'),
      '{"type":"control_response","response":{"subtype":"error","request_id":"req-9","error":"Unsupported control request subtype: hook_callback"}}\n',
    );
    assert.equal(buildInterruptRequest('int-1'), '{"type":"control_request","request_id":"int-1","request":{"subtype":"interrupt"}}\n');
  });

  it('审批请求的两个子类型名都认；认不出的控制请求如实回绝，不产生事件', () => {
    for (const subtype of ['can_use_tool', 'permission_prompt']) {
      const h = harness();
      h.session.handleLine(
        JSON.stringify({
          type: 'control_request',
          request_id: 'perm-1',
          request: { subtype, tool_name: 'Bash', input: { command: 'npm test' }, tool_use_id: 'toolu-1' },
        }),
      );
      assert.deepEqual(h.events, [
        {
          type: 'permission.request',
          requestId: 'perm-1',
          summary: 'Bash npm test',
          kind: 'command',
          detail: { command: ['npm test'], paths: null },
          optionOutcomes: { allow: 'allow', deny: 'deny' },
          options: [
            { id: 'allow', label: '允许' },
            { id: 'deny', label: '拒绝' },
          ],
        },
      ]);
      assert.deepEqual(h.sent, []);
    }
    const h = harness();
    h.session.handleLine(JSON.stringify({ type: 'control_request', request_id: 'x-1', request: { subtype: 'hook_callback' } }));
    assert.deepEqual(h.events, []);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0] ?? '', /"subtype":"error"/);
    assert.match(h.sent[0] ?? '', /Unsupported control request subtype: hook_callback/);
  });

  it('答复审批：允许、拒绝、用文字给出反馈，文字原样交给智能体（FR-PRM-05）', () => {
    const ask = JSON.stringify({
      type: 'control_request',
      request_id: 'perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' } },
    });
    const allow = harness();
    allow.session.handleLine(ask);
    allow.session.respond('perm-1', { optionId: 'allow' });
    assert.match(allow.sent[0] ?? '', /"behavior":"allow"/);

    const deny = harness();
    deny.session.handleLine(ask);
    deny.session.respond('perm-1', { optionId: 'deny' });
    assert.match(deny.sent[0] ?? '', /"behavior":"deny","message":"用户拒绝了这次操作"/);

    const feedback = harness();
    feedback.session.handleLine(ask);
    feedback.session.respond('perm-1', { text: '别跑测试，先看看' });
    assert.match(feedback.sent[0] ?? '', /"behavior":"deny","message":"别跑测试，先看看"/);

    const unknown = harness();
    unknown.session.handleLine(ask);
    assert.throws(() => unknown.session.respond('perm-1', { optionId: 'maybe' }), /不认识的处理方式/);
    assert.deepEqual(unknown.sent, []);
    // 答过一次之后这条请求就不在了，不能重复答复。
    assert.throws(() => allow.session.respond('perm-1', { optionId: 'allow' }), /已经不在了/);
    assert.throws(() => allow.session.respond('perm-none', { optionId: 'allow' }), /已经不在了/);
  });

  it('提问：选项原样来自提供方，回答后把所选的选项交还；不在问题里的选项被拒', () => {
    const h = harness();
    h.session.handleLine(
      JSON.stringify({
        type: 'control_request',
        request_id: 'perm-q',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          input: { questions: [{ question: '用哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }] },
        },
      }),
    );
    assert.deepEqual(h.events, [
      {
        type: 'question',
        requestId: 'perm-q',
        text: '用哪个方案？',
        options: [
          { id: '方案 A', label: '方案 A' },
          { id: '方案 B', label: '方案 B' },
        ],
      },
    ]);
    assert.throws(() => h.session.respond('perm-q', { optionId: 'allow' }), /这个选项不在问题里/);
    h.session.respond('perm-q', { optionId: '方案 B' });
    assert.match(h.sent[0] ?? '', /"behavior":"allow","updated_input":\{.*"answers":\{"用哪个方案？":\["方案 B"\]}/);
  });

  it('会话结束后不再处理任何帧，也不能再写；没等到结果的消息如实报错', () => {
    const h = harness();
    h.session.write('hello');
    h.session.handleLine(JSON.stringify(recorded[0]));
    h.session.finish({ exitCode: 0, signal: null });
    assert.deepEqual(byType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'error', message: '提供方进程在回合结束前退出了' }]);
    assert.deepEqual(byType(h.events, 'exited'), [{ type: 'exited', exitCode: 0, signal: null }]);
    const count = h.events.length;
    h.session.handleLine(JSON.stringify(recorded[2]));
    assert.equal(h.events.length, count);
    assert.equal(h.session.alive, false);
    assert.throws(() => h.session.write('再来'), /会话已经结束/);
    assert.throws(() => h.session.respond('perm-1', { optionId: 'allow' }), /会话已经结束/);
    assert.throws(() => h.session.interrupt(), /会话已经结束/);
    h.session.finish({ exitCode: 1, signal: null });
    assert.equal(h.events.length, count, 'finish 只生效一次');
  });
});

describe('行切分与活动摘要', () => {
  it('跨块切行，超长的一行抛错，流结束时取出最后一行', () => {
    const splitter = new LineSplitter(10);
    assert.deepEqual(splitter.push('{"a":'), []);
    assert.deepEqual(splitter.push('1}\n{"b'), ['{"a":1}']);
    assert.deepEqual(splitter.push('":2}'), []);
    assert.equal(splitter.flush(), '{"b":2}');
    assert.equal(splitter.flush(), null);
    assert.throws(() => splitter.push('x'.repeat(11)), /超过 10 个字符/);
  });

  it('活动摘要原样取命令或文件路径，太长时截断', () => {
    assert.equal(summarizeToolUse('Bash', { command: 'npm test', description: 'run' }), 'Bash npm test');
    assert.equal(summarizeToolUse('Write', { file_path: '/tmp/a.txt', content: 'hello' }), 'Write /tmp/a.txt');
    assert.equal(summarizeToolUse('WebSearch', { query: 'agent protocol' }), 'WebSearch agent protocol');
    assert.equal(summarizeToolUse('NotebookEdit', { notebook_path: '/tmp/n.ipynb' }), 'NotebookEdit /tmp/n.ipynb');
    assert.equal(summarizeToolUse('Custom', { zzz: 1, aaa: 2 }), 'Custom zzz, aaa');
    assert.equal(summarizeToolUse('NoInput', undefined), 'NoInput');
    assert.equal(summarizeToolUse('Bash', { command: 'x'.repeat(400) }).length, 301);
  });
});

it('FR-THR-05 图片以独立内容块交给 Claude', () => {
  const frame = JSON.parse(buildUserMessage('看图', [{ mediaType: 'image/jpeg', data: 'YWJj' }]));
  assert.deepEqual(frame.message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'YWJj' } },
    { type: 'text', text: '看图' },
  ]);
});

describe('FR-USE-09 终帧去重', () => {
  const result = (uuid?: string) => JSON.stringify({ type: 'result', subtype: 'success', uuid, session_id: 'same-session',
    usage: { input_tokens: 19, cache_read_input_tokens: 70, cache_creation_input_tokens: 12, output_tokens: 9 } });

  it('上轮结果延迟重放时，不能再次记账或提前结束当前回合', () => {
    const { session, events } = harness();
    session.write('第一轮');
    session.handleLine(result('first'));
    session.write('第二轮');
    session.handleLine(result('first'));
    assert.equal(byType(events, 'usage').length, 1);
    assert.equal(byType(events, 'turn.ended').length, 1);
    session.handleLine(result('second'));
    assert.equal(byType(events, 'usage').length, 2, '不同结果恰好用量相同也各算一次');
    assert.equal(byType(events, 'turn.ended').length, 2);
  });

  it('结果没有 uuid 时，不能仅凭会话标识与令牌数相同合并两轮', () => {
    const { session, events } = harness();
    for (const uuid of [undefined, undefined, '', '']) {
      session.write('相同的任务');
      session.handleLine(result(uuid));
    }
    assert.equal(byType(events, 'usage').length, 4);
    assert.equal(byType(events, 'turn.ended').length, 4);
  });
});

describe('FR-USE-09 结果同时包含总用量和多模型明细', () => {
  const summary = {
    type: 'result', subtype: 'success', uuid: 'multi-model',
    usage: { input_tokens: 6, output_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
  };
  const first = { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 1 };
  const second = { inputTokens: 3, outputTokens: 6, cacheReadInputTokens: 2, cacheCreationInputTokens: 1 };

  it('明细完全对得上时仅保留分模型数据，同一终帧再次到达也不能再记一次', () => {
    const { session, events } = harness();
    session.write('多模型任务');
    session.handleLine(JSON.stringify({ ...summary, modelUsage: { a: first, b: second } }));
    session.handleLine(JSON.stringify({ ...summary, modelUsage: { b: second, a: first } }));
    assert.deepEqual(byType(events, 'usage'), [
      { type: 'usage', model: 'a', inputTokens: 5, outputTokens: 2, cachedTokens: 1, cacheWriteTokens: 1 },
      { type: 'usage', model: 'b', inputTokens: 6, outputTokens: 6, cachedTokens: 2, cacheWriteTokens: 1 },
    ]);
    assert.equal(byType(events, 'turn.ended').length, 1);
  });

  it('明细夹带额外输出或将缓存读取算成写入时仅保留原始总量，不冒认具体模型', () => {
    for (const mismatch of [{ outputTokens: 9 }, { cacheReadInputTokens: 1, cacheCreationInputTokens: 2 }]) {
      const { session, events } = harness();
      session.write('多模型任务');
      session.handleLine(JSON.stringify({ ...summary, modelUsage: { a: first, b: { ...second, ...mismatch } } }));
      assert.deepEqual(byType(events, 'usage'), [
        { type: 'usage', model: null, inputTokens: 11, outputTokens: 8, cachedTokens: 3, cacheWriteTokens: 2 },
      ]);
    }
  });
});
