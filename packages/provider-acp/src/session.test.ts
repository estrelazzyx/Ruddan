import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { AcpSession } from './session.ts';

interface Kit {
  session: AcpSession;
  events: ProviderEvent[];
  /** 已经写出去的行，按 JSON 解析。 */
  lines: () => Record<string, unknown>[];
  /** 某一类请求（按方法名）。 */
  sent: (method: string) => Record<string, unknown>[];
  reply: (id: unknown, result: unknown) => void;
  fail: (id: unknown, code: number, message: string) => void;
  agent: (id: number | string, method: string, params: unknown) => void;
  notify: (method: string, params: unknown) => void;
  givenUp: string[];
}

function make(options: { resumeSessionId?: string } = {}): Kit {
  const raw: string[] = [];
  const events: ProviderEvent[] = [];
  const givenUp: string[] = [];
  const session = new AcpSession({
    emit: (event) => events.push(event),
    sink: { write: (line) => raw.push(line) },
    cwd: '/tmp/proj',
    client: { name: 'test', version: '0.0.0' },
    resumeSessionId: options.resumeSessionId ?? null,
    onGiveUp: (reason) => givenUp.push(reason),
  });
  const lines = (): Record<string, unknown>[] => raw.map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    session,
    events,
    lines,
    sent: (method) => lines().filter((line) => line.method === method),
    reply: (id, result) => session.handleLine(JSON.stringify({ jsonrpc: '2.0', id, result })),
    fail: (id, code, message) => session.handleLine(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })),
    agent: (id, method, params) => session.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params })),
    notify: (method, params) => session.handleLine(JSON.stringify({ jsonrpc: '2.0', method, params })),
    givenUp,
  };
}

/** 走到“握手完成、会话就绪”。默认第 1 版、不支持加载。 */
function ready(kit: Kit, options: { loadSession?: boolean } = {}): void {
  kit.session.start();
  const init = kit.sent('initialize')[0];
  assert.ok(init !== undefined, '先发 initialize');
  kit.reply(init.id, {
    protocolVersion: 1,
    agentCapabilities: { loadSession: options.loadSession ?? false },
    agentInfo: { name: 'fake-acp', version: '0.0.1' },
  });
  const created = kit.sent('session/new')[0];
  assert.ok(created !== undefined, '握手后建会话');
  kit.reply(created.id, { sessionId: 's-1' });
}

const turnEnded = (events: ProviderEvent[]): Extract<ProviderEvent, { type: 'turn.ended' }>[] =>
  events.filter((event): event is Extract<ProviderEvent, { type: 'turn.ended' }> => event.type === 'turn.ended');

const update = (kit: Kit, value: Record<string, unknown>): void => {
  kit.notify('session/update', { sessionId: kit.session.currentSessionId ?? 's-1', update: value });
};

describe('ACP 会话：协议消息与提供方事件的互相翻译（FR-PRV-02、04）', () => {
  it('FR-PRV-02 握手 → 建会话 → 就绪；就绪前的消息先排着，不丢', () => {
    const kit = make();
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    assert.deepEqual(init.params, { protocolVersion: 1, clientInfo: { name: 'test', version: '0.0.0' }, clientCapabilities: {} });

    kit.session.write('先说一句');
    assert.equal(kit.sent('session/prompt').length, 0, '会话还没建好，不能发提示');

    kit.reply(init.id, { protocolVersion: 1, agentCapabilities: { loadSession: false } });
    const created = kit.sent('session/new')[0];
    assert.ok(created !== undefined);
    kit.reply(created.id, { sessionId: 's-1' });

    assert.deepEqual(kit.events[0], { type: 'session.ready', sessionId: 's-1' });
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined, '就绪后把排着的消息发出去');
    assert.deepEqual(prompt.params, { sessionId: 's-1', prompt: [{ type: 'text', text: '先说一句' }] });
  });

  it('FR-PRV-04 一轮对话：文本增量、用量、回合结束；进程还活着，可以接着聊', () => {
    const kit = make();
    ready(kit);
    kit.session.write('hello');
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined);

    update(kit, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } });
    update(kit, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '！' } });
    assert.deepEqual(
      kit.events.filter((event) => event.type === 'text.delta').map((event) => (event.type === 'text.delta' ? event.text : '')),
      ['你好', '！'],
    );

    kit.reply(prompt.id, { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 3 } });
    assert.deepEqual(
      kit.events.filter((event) => event.type === 'usage'),
      [{ type: 'usage', inputTokens: 12, outputTokens: 3 }],
    );
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', reason: 'completed' }]);
    assert.equal(kit.session.alive, true);

    kit.session.write('再来');
    assert.equal(kit.sent('session/prompt').length, 2, '回合结束后可以接着发');
  });

  it('FR-THR-12 一次只跑一轮：回合进行中的消息排到下一轮；空消息不产生回合', () => {
    const kit = make();
    ready(kit);
    kit.session.write('a');
    kit.session.write('b');
    kit.session.write('   ');
    assert.equal(kit.sent('session/prompt').length, 1, '第二轮排在后面');

    const first = kit.sent('session/prompt')[0];
    assert.ok(first !== undefined);
    kit.reply(first.id, { stopReason: 'end_turn' });
    const prompts = kit.sent('session/prompt');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[1]?.params, { sessionId: 's-1', prompt: [{ type: 'text', text: 'b' }] });
  });

  it('FR-PRM-03、FR-PRM-01 权限请求：类别、命令、文件与选项含义原样交给上层；答复按选项 ID 送回', () => {
    const kit = make();
    ready(kit);
    kit.session.write('跑测试');
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined);

    kit.agent(7, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-1', title: '运行测试', kind: 'execute', rawInput: { command: ['npm', 'test'] }, locations: [{ path: 'src/a.ts' }] },
      options: [
        { optionId: 'yes', name: '允许', kind: 'allow_once' },
        { optionId: 'no', name: '拒绝', kind: 'reject_once' },
      ],
    });
    const asked = kit.events.find((event) => event.type === 'permission.request');
    assert.ok(asked !== undefined);
    if (asked?.type === 'permission.request') {
      assert.deepEqual(
        { requestId: asked.requestId, kind: asked.kind, detail: asked.detail, outcomes: asked.optionOutcomes },
        {
          requestId: 'call-1',
          kind: 'command',
          detail: { command: ['npm', 'test'], paths: ['src/a.ts'] },
          outcomes: { yes: 'allow', no: 'deny' },
        },
      );
    }

    kit.session.respond('call-1', { optionId: 'yes' });
    const answer = kit.lines().find((line) => line.id === 7);
    assert.deepEqual(answer?.result, { outcome: { outcome: 'selected', optionId: 'yes' } });
    assert.throws(() => kit.session.respond('call-1', { optionId: 'yes' }), /已经不在了/);
  });

  it('FR-PRM-05 直接输入文字 = 拒绝并给出反馈：优先回“拒绝这一次”，反馈排到下一轮', () => {
    const kit = make();
    ready(kit);
    kit.session.write('删库');
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined);

    kit.agent(8, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-2', title: '执行命令', kind: 'execute' },
      options: [
        { optionId: 'yes', name: '允许', kind: 'allow_once' },
        { optionId: 'no', name: '拒绝', kind: 'reject_once' },
        { optionId: 'never', name: '总是拒绝', kind: 'reject_always' },
      ],
    });
    kit.session.respond('call-2', { text: '别删数据库，改成软删除' });
    const answer = kit.lines().find((line) => line.id === 8);
    assert.deepEqual(answer?.result, { outcome: { outcome: 'selected', optionId: 'no' } }, '拒绝这一次');

    kit.reply(prompt.id, { stopReason: 'cancelled' });
    assert.deepEqual(turnEnded(kit.events).at(-1), { type: 'turn.ended', reason: 'interrupted' });
    const prompts = kit.sent('session/prompt');
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts[1]?.params, { sessionId: 's-1', prompt: [{ type: 'text', text: '别删数据库，改成软删除' }] });
  });

  it('FR-PRV-06 中断：发 session/cancel，挂着的请求如实回“已取消”，回合以中断收尾', () => {
    const kit = make();
    ready(kit);
    kit.session.write('long');
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined);
    kit.agent(9, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-3', title: '写入文件', kind: 'edit' },
      options: [{ optionId: 'o', name: 'OK', kind: 'allow_once' }],
    });

    kit.session.interrupt();
    assert.deepEqual(kit.sent('session/cancel')[0]?.params, { sessionId: 's-1' });
    const cancelled = kit.lines().find((line) => line.id === 9);
    assert.deepEqual(cancelled?.result, { outcome: { outcome: 'cancelled' } });
    // 这些请求是 Ruddan 替人作废的：告诉上层撤回待办，撤回发生在回合收尾之前。
    assert.deepEqual(kit.events.filter((event) => event.type === 'request.cancelled'), [{ type: 'request.cancelled', requestId: 'call-3' }]);
    assert.equal(turnEnded(kit.events).length, 0, '回合还没收尾');
    assert.throws(() => kit.session.respond('call-3', { optionId: 'o' }), /已经不在了/);

    kit.reply(prompt.id, { stopReason: 'cancelled' });
    assert.deepEqual(turnEnded(kit.events).at(-1), { type: 'turn.ended', reason: 'interrupted' });
    assert.equal(kit.session.alive, true);
  });

  it('FR-PRV-06 提问请求随中断一起作废；结束会话时不逐条报撤回，协议之外的行只提示一次、不算错误', () => {
    const kit = make();
    ready(kit);
    kit.session.write('long');
    kit.agent(11, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-5', title: '写入文件', kind: 'edit' },
      options: [{ optionId: 'o', name: 'OK', kind: 'allow_once' }],
    });
    kit.agent(12, 'session/request_elicitation', {
      sessionId: 's-1',
      message: '用哪个方案？',
      mode: 'form',
      requestedSchema: { type: 'object', properties: { plan: { type: 'string', enum: ['甲', '乙'] } }, required: ['plan'] },
    });
    kit.session.handleLine('some agent banner on stdout');
    kit.session.handleLine('another banner');
    assert.deepEqual(kit.events.filter((event) => event.type === 'notice').map((event) => (event.type === 'notice' ? event.message : '')), [
      '提供方发来不是 JSON-RPC 的一行，协议之外的输出被忽略了',
    ]);

    const question = kit.events.find(event => event.type === 'question');
    assert.ok(question);
    kit.session.interrupt();
    assert.deepEqual(kit.events.filter((event) => event.type === 'request.cancelled').map((event) => (event.type === 'request.cancelled' ? event.requestId : '')), [
      'call-5',
      question.requestId,
    ]);
    assert.deepEqual(kit.lines().find((line) => line.id === 12)?.result, { action: 'cancel' });

    // 另起一个会话：直接结束时由上层按“会话结束”统一收掉待办，不逐条报。
    const other = make();
    ready(other);
    other.session.write('long');
    other.agent(13, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-6', title: '写入文件', kind: 'edit' },
      options: [{ optionId: 'o', name: 'OK', kind: 'allow_once' }],
    });
    other.session.kill();
    assert.deepEqual(other.events.filter((event) => event.type === 'request.cancelled'), []);
    assert.deepEqual(other.lines().find((line) => line.id === 13)?.result, { outcome: { outcome: 'cancelled' } });
  });

  it('FR-PRV-02 第 2 版：按标识恢复会话，回合结束以状态更新为准，应答不再重复收尾', () => {
    const kit = make({ resumeSessionId: 's-old' });
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.reply(init.id, { protocolVersion: 2, capabilities: { session: {} }, info: { name: 'acme', version: '2.0.0' } });

    const resume = kit.sent('session/resume')[0];
    assert.ok(resume !== undefined, '第 2 版用 session/resume');
    assert.deepEqual(resume.params, { sessionId: 's-old', cwd: '/tmp/proj', mcpServers: [] });
    kit.reply(resume.id, {});
    assert.deepEqual(kit.events[0], { type: 'session.ready', sessionId: 's-old' });

    kit.session.write('hello');
    const prompt = kit.sent('session/prompt')[0];
    assert.ok(prompt !== undefined);
    update(kit, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', usage: { inputTokens: 7, outputTokens: 2 } });
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', reason: 'completed' }]);
    assert.deepEqual(kit.events.filter((event) => event.type === 'usage'), [{ type: 'usage', inputTokens: 7, outputTokens: 2 }]);

    kit.reply(prompt.id, {});
    assert.equal(turnEnded(kit.events).length, 1, '同一轮只收尾一次');
  });

  it('FR-PRV-02 第 1 版恢复：智能体声明过 loadSession 才能加载；加载失败如实说，再开新会话', () => {
    const kit = make({ resumeSessionId: 's-old' });
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.reply(init.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    const load = kit.sent('session/load')[0];
    assert.ok(load !== undefined);
    assert.deepEqual(load.params, { sessionId: 's-old', cwd: '/tmp/proj', mcpServers: [] });

    kit.fail(load.id, -32602, 'unknown session');
    // 加载失败、改开新会话是一句提示，不是错误：线程不该因此显示成失败。
    assert.deepEqual(kit.events.filter((event) => event.type === 'error'), []);
    const notice = kit.events.find((event) => event.type === 'notice');
    assert.ok(notice !== undefined);
    if (notice?.type === 'notice') assert.match(notice.message, /改为新会话/);
    const created = kit.sent('session/new')[0];
    assert.ok(created !== undefined);
    kit.reply(created.id, { sessionId: 's-new' });
    assert.deepEqual(kit.events.at(-1), { type: 'session.ready', sessionId: 's-new' });
  });

  it('FR-PRV-02 智能体不支持恢复时，如实说一声，直接开新会话', () => {
    const kit = make({ resumeSessionId: 's-old' });
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.reply(init.id, { protocolVersion: 1, agentCapabilities: { loadSession: false } });
    const notice = kit.events.find((event) => event.type === 'notice');
    assert.ok(notice !== undefined);
    if (notice?.type === 'notice') assert.match(notice.message, /不支持恢复会话/);
    assert.deepEqual(kit.events.filter((event) => event.type === 'error'), []);
    assert.equal(kit.sent('session/new').length, 1);
  });

  it('FR-PRV-02 握手失败：如实报错，并让驱动结束进程', () => {
    const kit = make();
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.fail(init.id, -32601, 'no initialize here');
    const error = kit.events.find((event) => event.type === 'error');
    assert.ok(error !== undefined);
    if (error?.type === 'error') assert.match(error.message, /initialize/);
    assert.equal(kit.givenUp.length, 1);
  });

  it('FR-PRV-02 智能体调 Ruddan 没有的方法：如实回绝，不假装做到', () => {
    const kit = make();
    ready(kit);
    kit.agent(11, 'fs/read_text_file', { path: '/etc/passwd' });
    const answer = kit.lines().find((line) => line.id === 11);
    assert.deepEqual(answer?.error, { code: -32601, message: 'Method not found: fs/read_text_file' });
  });

  it('FR-INB-11 提问：枚举变成选项，答复送回表单内容；要开网页的提问如实回绝', () => {
    const kit = make();
    ready(kit);
    kit.agent(9, 'session/request_elicitation', {
      sessionId: 's-1',
      message: '用哪种方式？',
      mode: 'form',
      requestedSchema: { type: 'object', properties: { approach: { type: 'string', enum: ['quick', 'safe'] } }, required: ['approach'] },
    });
    const asked = kit.events.find((event) => event.type === 'question');
    assert.ok(asked !== undefined);
    if (asked?.type === 'question') {
      assert.deepEqual(
        { text: asked.text, options: asked.options },
        {
          text: '用哪种方式？',
          options: [
            { id: 'quick', label: 'quick' },
            { id: 'safe', label: 'safe' },
          ],
        },
      );
    }
    kit.session.respond(asked.requestId, { optionId: 'safe' });
    const answer = kit.lines().find((line) => line.id === 9);
    assert.deepEqual(answer?.result, { action: 'accept', content: { approach: 'safe' } });

    kit.agent(10, 'session/request_elicitation', { message: '去网页里填', mode: 'url', url: 'https://example.com' });
    const refusal = kit.lines().find((line) => line.id === 10);
    assert.deepEqual(refusal?.result, { action: 'cancel' });
    assert.ok(kit.events.some((event) => event.type === 'error'));
  });

  it('FR-INB-05、11 新进程复用提问序号仍可答复，数字与同名字符串分别回到原请求', () => {
    const first = make();
    const next = make();
    const ask = (kit: Kit, id: number | string, message = '项目名？') => kit.agent(id, 'session/request_elicitation', {
      sessionId: 's-1', message, mode: 'form',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    });
    const questions = (kit: Kit) => kit.events.filter(event => event.type === 'question');
    ready(first);
    ask(first, 9);
    const old = questions(first)[0]!.requestId;
    first.session.respond(old, { text: '甲' });
    ready(next);
    ask(next, 9);
    const current = questions(next)[0]!.requestId;
    assert.notEqual(current, old);
    assert.throws(() => next.session.respond(old, { text: '旧回复' }), /已经不在了/);
    ask(next, 9);
    ask(next, '9');
    assert.equal(questions(next).length, 2);
    const named = questions(next)[1]!.requestId;
    assert.notEqual(named, current);
    next.session.respond(named, { text: '丙' });
    next.session.respond(current, { text: '乙' });
    ask(next, 9);
    assert.equal(questions(next).length, 2);
    assert.deepEqual(next.lines().filter(line => line.result).map(line => [line.id, line.result]), [
      ['9', { action: 'accept', content: { name: '丙' } }],
      [9, { action: 'accept', content: { name: '乙' } }],
    ]);
    // 旧请求已经完成，提供方现在可以用原编号询问另一件事。
    ask(next, 9, '分支名？');
    const followup = questions(next)[2];
    assert.ok(followup);
    assert.notEqual(followup.requestId, current);
    next.session.respond(followup.requestId, { text: 'main' });
    next.session.write('下一轮');
    ask(next, 9, '分支名？');
    assert.equal(questions(next).length, 4);
    assert.notEqual(questions(next)[3]!.requestId, followup.requestId);
  });

  it('FR-PRV-06 进程在回合中间退出：这一轮如实收尾，未决请求作废', () => {
    const kit = make();
    ready(kit);
    kit.session.write('half');
    kit.agent(12, 'session/request_permission', {
      sessionId: 's-1',
      toolCall: { toolCallId: 'call-4', title: 'x' },
      options: [{ optionId: 'o', name: 'OK', kind: 'allow_once' }],
    });
    kit.session.finish({ exitCode: 1, signal: null, error: '提供方进程退出了（退出码 1）' });
    assert.deepEqual(turnEnded(kit.events).at(-1), {
      type: 'turn.ended',
      reason: 'error',
      message: '提供方进程退出了（退出码 1）',
    });
    assert.deepEqual(kit.events.at(-1), { type: 'exited', exitCode: 1, signal: null });
    assert.equal(kit.session.alive, false);
    assert.throws(() => kit.session.write('x'), /已经结束/);
  });

  it('协议之外的输出只提示一次，不算错误，不打断会话', () => {
    const kit = make();
    ready(kit);
    kit.session.handleLine('fake-agent starting...');
    kit.session.handleLine('another banner');
    assert.deepEqual(kit.events.filter((event) => event.type === 'notice'), [
      { type: 'notice', message: '提供方发来不是 JSON-RPC 的一行，协议之外的输出被忽略了' },
    ]);
    assert.deepEqual(kit.events.filter((event) => event.type === 'error'), []);
    assert.equal(kit.session.alive, true);
  });
});
