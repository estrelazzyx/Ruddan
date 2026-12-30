import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LineSplitter,
  buildCancel,
  buildClose,
  buildElicitationResponse,
  buildInitialize,
  buildPermissionResponse,
  buildPrompt,
  buildSessionLoad,
  buildSessionNew,
  buildSessionResume,
  elicitationContent,
  handshakeOf,
  isElicitation,
  isResponse,
  looksRateLimited,
  parseLine,
  permissionAskOf,
  permissionEventOf,
  questionOf,
  stopReasonOf,
  updateOf,
  usageOf,
} from './protocol.ts';

const json = (line: string): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>;

describe('ACP 协议的编解码（FR-PRV-02）', () => {
  it('FR-PRV-02 按行切分：分块到达、一次多行、末尾没有换行都能处理；单行超限报错', () => {
    const splitter = new LineSplitter(1000);
    assert.deepEqual(splitter.push('{"a":'), []);
    assert.deepEqual(splitter.push('1}\n{"b":2}\n{"c"'), ['{"a":1}', '{"b":2}']);
    assert.equal(splitter.flush(), '{"c"');
    assert.equal(splitter.flush(), null);

    const small = new LineSplitter(8);
    assert.throws(() => small.push('123456789'), /超过 8 字节/);
  });

  it('JSON-RPC 2.0：请求、通知、应答、错误应答都认识；坏行与没有标识的应答返回 null', () => {
    assert.deepEqual(parseLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'), {
      id: 1,
      method: 'initialize',
      params: {},
    });
    assert.deepEqual(parseLine('{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s"}}'), {
      id: undefined,
      method: 'session/cancel',
      params: { sessionId: 's' },
    });
    const response = parseLine('{"jsonrpc":"2.0","id":"7","result":{"sessionId":"s-1"}}');
    assert.ok(response !== null && isResponse(response));
    if (isResponse(response)) assert.deepEqual(response.result, { sessionId: 's-1' });

    const failed = parseLine('{"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"nope"}}');
    assert.ok(failed !== null && isResponse(failed));
    if (isResponse(failed)) assert.deepEqual(failed.error, { code: -32601, message: 'nope' });

    assert.equal(parseLine('not json'), null);
    assert.equal(parseLine('[]'), null);
    assert.equal(parseLine('42'), null);
    assert.equal(parseLine('{"jsonrpc":"2.0","result":{}}'), null, '没有标识的应答对不上任何请求');
  });

  it('FR-PRV-02、FR-PRV-13 握手：第 1 版看 agentInfo 与 agentCapabilities，第 2 版看 info 与 capabilities', () => {
    assert.deepEqual(
      handshakeOf({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'acme', version: '2.1.0' } }),
      { protocolVersion: 1, agentName: 'acme', agentVersion: '2.1.0', canLoadSession: true },
    );
    assert.deepEqual(
      handshakeOf({ protocolVersion: 2, capabilities: { session: { fork: {} } }, info: { name: 'acme2', version: '3.0.0' } }),
      { protocolVersion: 2, agentName: 'acme2', agentVersion: '3.0.0', canLoadSession: false },
    );
    assert.deepEqual(handshakeOf({ protocolVersion: 1 }), { protocolVersion: 1, agentName: null, agentVersion: null, canLoadSession: false });
    assert.deepEqual(handshakeOf(null), { protocolVersion: 1, agentName: null, agentVersion: null, canLoadSession: false });
  });

  it('FR-PRV-02 发出的请求形状：握手、新建、加载、恢复、提示、取消、关闭', () => {
    assert.deepEqual(json(buildInitialize(1, 1, { name: 'marina', version: '0.1.0' })), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientInfo: { name: 'marina', version: '0.1.0' }, clientCapabilities: {} },
    });
    assert.deepEqual(json(buildSessionNew(2, '/tmp/p')), {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: '/tmp/p', mcpServers: [] },
    });
    assert.deepEqual(json(buildSessionLoad(3, 's-old', '/tmp/p')).params, { sessionId: 's-old', cwd: '/tmp/p', mcpServers: [] });
    assert.deepEqual(json(buildSessionResume(4, 's-old', '/tmp/p')).method, 'session/resume');
    assert.deepEqual(json(buildPrompt(5, 's-1', 'hello')), {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: { sessionId: 's-1', prompt: [{ type: 'text', text: 'hello' }] },
    });
    assert.deepEqual(json(buildCancel('s-1')), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's-1' } });
    assert.deepEqual(json(buildClose('s-1')), { jsonrpc: '2.0', method: 'session/close', params: { sessionId: 's-1' } });
  });

  it('FR-PRM-03 权限请求：类别、命令、文件、选项含义都从协议里取；拒绝项优先“拒绝这一次”', () => {
    const ask = permissionAskOf({
      sessionId: 's-1',
      toolCall: {
        toolCallId: 'call-1',
        title: 'Run tests',
        kind: 'execute',
        rawInput: { command: ['npm', 'test'] },
        locations: [{ path: 'src/a.ts' }],
      },
      options: [
        { optionId: 'yes', name: '允许这一次', kind: 'allow_once' },
        { optionId: 'always', name: '总是允许', kind: 'allow_always' },
        { optionId: 'no', name: '拒绝', kind: 'reject_once' },
        { optionId: 'never', name: '总是拒绝', kind: 'reject_always' },
      ],
    });
    assert.ok(ask !== null);
    if (ask === null) return;
    assert.deepEqual(
      { id: ask.requestId, kind: ask.kind, summary: ask.summary, command: ask.command, paths: ask.paths, reject: ask.rejectOptionId },
      { id: 'call-1', kind: 'command', summary: 'Run tests', command: ['npm', 'test'], paths: ['src/a.ts'], reject: 'no' },
    );
    assert.deepEqual(ask.optionOutcomes, { yes: 'allow', always: 'allow', no: 'deny', never: 'deny' });
    assert.deepEqual(ask.options.map((option) => option.id), ['yes', 'always', 'no', 'never'], '选项原样透传');

    const event = permissionEventOf(ask);
    assert.equal(event.type, 'permission.request');
    assert.deepEqual(event.detail, { command: ['npm', 'test'], paths: ['src/a.ts'] });
    assert.deepEqual(event.optionOutcomes, { yes: 'allow', always: 'allow', no: 'deny', never: 'deny' });
  });

  it('FR-PRM-01 权限请求的分类：改文件是 fileEdit，删除与移动按“其他”，说不清就不编', () => {
    const of = (kind: string | undefined): string | null => {
      const ask = permissionAskOf({
        toolCall: { toolCallId: 'c', kind },
        options: [{ optionId: 'o', name: 'OK', kind: 'allow_once' }],
      });
      return ask === null ? null : ask.kind;
    };
    assert.equal(of('execute'), 'command');
    assert.equal(of('edit'), 'fileEdit');
    assert.equal(of('delete'), 'other', '删除不自动放行，宁可多问');
    assert.equal(of('move'), 'other');
    assert.equal(of('read'), 'other');
    assert.equal(of(undefined), 'other');
  });

  it('FR-PRM-03 读不出能交给人的样子时返回 null：没有工具调用标识、没有选项、选项缺字段', () => {
    assert.equal(permissionAskOf({ toolCall: { title: 'x' }, options: [{ optionId: 'o', name: 'n' }] }), null);
    assert.equal(permissionAskOf({ toolCall: { toolCallId: 'c' }, options: [] }), null);
    assert.equal(permissionAskOf({ toolCall: { toolCallId: 'c' } }), null);
    assert.equal(permissionAskOf({ toolCall: { toolCallId: 'c' }, options: [{ name: 'n' }] }), null);
    assert.equal(permissionAskOf({ toolCall: { toolCallId: 'c' }, options: [{ optionId: 'o' }] }), null);
    assert.equal(permissionAskOf(null), null);
  });

  it('FR-PRV-04 会话更新：文本增量、工具调用、工具结果、回合结束；认不出的更新不解读', () => {
    assert.deepEqual(updateOf({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } }), {
      kind: 'event',
      event: { type: 'text.delta', text: '你好' },
    });
    const call = updateOf({
      update: { sessionUpdate: 'tool_call', toolCallId: 'c-1', title: '读取文件', kind: 'read', rawInput: { path: 'a.ts' } },
    });
    assert.equal(call.kind, 'event');
    if (call.kind === 'event') {
      assert.equal(call.event.type, 'tool.call');
      if (call.event.type === 'tool.call') {
        assert.deepEqual(
          { callId: call.event.callId, name: call.event.name, summary: call.event.summary, input: call.event.input },
          { callId: 'c-1', name: 'read', summary: '读取文件', input: '{"path":"a.ts"}' },
        );
      }
    }
    const result = updateOf({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'c-1', status: 'completed', rawOutput: { ok: true } } });
    assert.equal(result.kind, 'event');
    if (result.kind === 'event' && result.event.type === 'tool.result') {
      assert.deepEqual(
        { callId: result.event.callId, ok: result.event.ok, preview: result.event.outputPreview },
        { callId: 'c-1', ok: true, preview: '{"ok":true}' },
      );
    }
    assert.deepEqual(updateOf({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'c-1', status: 'in_progress' } }), { kind: 'ignore' });
    assert.deepEqual(updateOf({ update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 4 } } }), {
      kind: 'turn-end',
      stopReason: 'end_turn',
      usage: { inputTokens: 3, outputTokens: 4 },
    });
    assert.deepEqual(updateOf({ update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } } }), { kind: 'ignore' });
    assert.deepEqual(updateOf({ update: { sessionUpdate: 'plan', entries: [] } }), { kind: 'ignore' });
    assert.deepEqual(updateOf({}), { kind: 'ignore' });
  });

  it('FR-PRV-04 结束原因：正常收尾与拒绝算做完；取消算中断；其余如实报错', () => {
    assert.deepEqual(stopReasonOf('end_turn'), { reason: 'completed' });
    assert.deepEqual(stopReasonOf(undefined), { reason: 'completed' });
    assert.deepEqual(stopReasonOf('refusal'), { reason: 'completed' });
    assert.deepEqual(stopReasonOf('cancelled'), { reason: 'interrupted' });
    assert.equal(stopReasonOf('max_tokens').reason, 'error');
    assert.match(stopReasonOf('max_tokens').message ?? '', /max_tokens/);
    assert.equal(stopReasonOf('something_new').reason, 'error');
  });

  it('用量可缺省：智能体没给就不报，不估', () => {
    assert.deepEqual(usageOf({ inputTokens: 10, outputTokens: 3 }), { inputTokens: 10, outputTokens: 3 });
    assert.deepEqual(usageOf({ inputTokens: 10 }), { inputTokens: 10, outputTokens: 0 });
    assert.equal(usageOf({}), null);
    assert.equal(usageOf(null), null);
    assert.equal(usageOf({ inputTokens: -1, outputTokens: 'x' }), null);
  });

  it('限流只能按错误说明判断；认不出时不报', () => {
    assert.equal(looksRateLimited('Rate limit exceeded, retry later'), true);
    assert.equal(looksRateLimited('429 Too Many Requests'), true);
    assert.equal(looksRateLimited('usage limit reached'), true);
    assert.equal(looksRateLimited('unknown error'), false);
  });
});

describe('ACP 的提问（FR-INB-11、FR-PRM-05）', () => {
  const form = (properties: Record<string, unknown>, required?: string[]): Record<string, unknown> => ({
    message: '选一个',
    mode: 'form',
    requestedSchema: { type: 'object', properties, ...(required === undefined ? {} : { required }) },
  });

  it('FR-INB-11 枚举与 oneOf 变成选项；字符串变成自由输入；布尔变成是与否', () => {
    const enumAsk = questionOf(form({ approach: { type: 'string', enum: ['quick', 'safe'] } }), 7);
    assert.equal(enumAsk.mode, 'choice');
    if (enumAsk.mode === 'choice') {
      assert.deepEqual(enumAsk.options, [
        { id: 'quick', label: 'quick' },
        { id: 'safe', label: 'safe' },
      ]);
      assert.equal(enumAsk.field, 'approach');
    }

    const oneOfAsk = questionOf(
      form({ target: { type: 'string', oneOf: [{ const: 'web', title: 'Web' }, { const: 'cli' }] } }),
      'q-1',
    );
    assert.equal(oneOfAsk.mode, 'choice');
    if (oneOfAsk.mode === 'choice') {
      assert.deepEqual(oneOfAsk.options, [
        { id: 'web', label: 'Web' },
        { id: 'cli', label: 'cli' },
      ]);
    }

    const booleanAsk = questionOf(form({ ok: { type: 'boolean' } }), 8);
    assert.equal(booleanAsk.mode, 'choice');
    if (booleanAsk.mode === 'choice') assert.deepEqual(booleanAsk.options.map((option) => option.id), ['true', 'false']);

    const textAsk = questionOf(form({ name: { type: 'string' } }), 9);
    assert.equal(textAsk.mode, 'text');
    if (textAsk.mode === 'text') assert.equal(textAsk.valueType, 'string');

    const numberAsk = questionOf(form({ count: { type: 'integer' } }), 10);
    assert.equal(numberAsk.mode, 'text');
    if (numberAsk.mode === 'text') assert.equal(numberAsk.valueType, 'number');
  });

  it('FR-INB-11 接不住的提问如实说：要开网页、一次问多项、什么都没问', () => {
    assert.equal(questionOf({ message: 'x', mode: 'url', url: 'https://example.com' }, 1).mode, 'unsupported');
    assert.equal(questionOf(form({ a: { type: 'string' }, b: { type: 'string' } }), 2).mode, 'unsupported');
    assert.equal(questionOf(form({}), 3).mode, 'unsupported');
    assert.equal(questionOf(null, 4).mode, 'unsupported');
  });

  it('FR-PRM-05 答复：选项要在问题里；自由输入按字段的类型转换；该写数字的不能填别的', () => {
    const choice = questionOf(form({ pick: { type: 'string', enum: ['a', 'b'] } }), 5);
    assert.deepEqual(elicitationContent(choice, { optionId: 'b' }), { pick: 'b' });
    assert.throws(() => elicitationContent(choice, { optionId: 'c' }), /不在问题里/);
    assert.throws(() => elicitationContent(choice, { text: '随便' }), /只能从给出的选项里选/);

    const text = questionOf(form({ note: { type: 'string' } }), 6);
    assert.deepEqual(elicitationContent(text, { text: '就这样' }), { note: '就这样' });
    assert.throws(() => elicitationContent(text, { optionId: 'a' }), /直接写一句/);

    const number = questionOf(form({ count: { type: 'number' } }), 7);
    assert.deepEqual(elicitationContent(number, { text: '42' }), { count: 42 });
    assert.throws(() => elicitationContent(number, { text: '很多' }), /数字/);

    const boolean = questionOf(form({ ok: { type: 'boolean' } }), 8);
    assert.deepEqual(elicitationContent(boolean, { optionId: 'true' }), { ok: true });
    assert.deepEqual(elicitationContent(boolean, { optionId: 'false' }), { ok: false });

    assert.throws(() => elicitationContent({ mode: 'unsupported', rawId: 9, text: 'x', why: 'y' }, { text: 'z' }), /没法答复/);
  });

  it('提问的请求名：第 1 版前后与第 2 版都能认；别的请求不当作提问', () => {
    assert.equal(isElicitation('session/request_elicitation'), true);
    assert.equal(isElicitation('elicitation/create'), true);
    assert.equal(isElicitation('session/request_permission'), false);
    assert.equal(isElicitation('session/update'), false);
  });

  it('FR-PRM-03 选项应答与取消应答的线上形状', () => {
    assert.deepEqual(json(buildPermissionResponse(7, 'yes')).result, { outcome: { outcome: 'selected', optionId: 'yes' } });
    assert.deepEqual(json(buildPermissionResponse(7, null)).result, { outcome: { outcome: 'cancelled' } });
    assert.deepEqual(json(buildElicitationResponse(9, 'decline')).result, { action: 'decline' });
    assert.deepEqual(json(buildElicitationResponse(9, 'accept', { pick: 'a' })).result, { action: 'accept', content: { pick: 'a' } });
  });
});
