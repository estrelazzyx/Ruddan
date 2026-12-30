import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { OpenCodeApiError } from './client.ts';
import { OpenCodeSession, type SessionApi } from './session.ts';
import type { ServerEvent } from './protocol.ts';

const SESSION = 'ses_main';
const CHILD = 'ses_child';

/** 一条事件。测试只关心类型和 data。 */
const ev = (type: string, data: Record<string, unknown>): ServerEvent => ({ type, id: 'evt', created: 1_700_000_000_000, directory: '/work', data });

const started = (sessionID = SESSION): ServerEvent => ev('session.execution.started', { sessionID });
const succeeded = (sessionID = SESSION): ServerEvent => ev('session.execution.succeeded', { sessionID });
const delta = (text: string, sessionID = SESSION): ServerEvent =>
  ev('session.text.delta', { sessionID, assistantMessageID: 'msg_1', ordinal: 0, delta: text });
const step = (tokens: Record<string, number>, sessionID = SESSION): ServerEvent =>
  ev('session.step.ended', {
    sessionID,
    assistantMessageID: 'msg_1',
    finish: 'stop',
    cost: 0.001,
    tokens: { reasoning: 0, cache: { read: 0, write: 0 }, ...tokens },
  });
const asked = (requestId: string, action: string, resources: string[], save: string[] = [], sessionID = SESSION): ServerEvent =>
  ev('permission.asked', { id: requestId, sessionID, action, resources, save, message: null });

/** 记录调用过什么的桩：会话要往外做的事都留在这里，不报错，除非测试让它报。 */
class RecordingApi implements SessionApi {
  readonly prompts: { sessionId: string; text: string; delivery: string | null }[] = [];
  readonly interrupts: string[] = [];
  readonly replies: { sessionId: string; requestId: string; decision: string; message: string | null }[] = [];
  failPrompt: Error | null = null;

  async prompt(sessionId: string, text: string, delivery: 'steer' | null): Promise<void> {
    this.prompts.push({ sessionId, text, delivery });
    if (this.failPrompt !== null) throw this.failPrompt;
  }

  async interrupt(sessionId: string): Promise<boolean | null> {
    this.interrupts.push(sessionId);
    return true;
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: 'once' | 'always' | 'reject',
    message: string | null,
  ): Promise<void> {
    this.replies.push({ sessionId, requestId, decision, message });
  }
}

interface Rig {
  session: OpenCodeSession;
  events: ProviderEvent[];
  api: RecordingApi;
}

function rig(): Rig {
  const events: ProviderEvent[] = [];
  const api = new RecordingApi();
  const session = new OpenCodeSession({ emit: (event) => events.push(event), api });
  session.ready(SESSION);
  events.length = 0;
  return { session, events, api };
}

const types = (events: ProviderEvent[]): string[] => events.map((event) => event.type);
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe('对话（FR-PRV-02、04）', () => {
  it('文字增量照原样往前传，回合结束时把这一轮的用量报一次', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.step.started', { sessionID: SESSION, assistantMessageID: 'msg_1', agent: 'build', model: { providerID: 'p', id: 'm' }, started: 1 }));
    session.handle(delta('你好，'));
    session.handle(delta('世界'));
    session.handle(ev('session.text.ended', { sessionID: SESSION, assistantMessageID: 'msg_1', ordinal: 0, text: '你好，世界' }));
    session.handle(step({ input: 120, output: 45 }));
    session.handle({ ...step({ input: 80, output: 10 }), id: 'evt_2' });
    session.handle(succeeded());
    assert.deepEqual(
      events.map((event) => (event.type === 'text.delta' ? [event.type, event.text] : event.type)),
      [['text.delta', '你好，'], ['text.delta', '世界'], 'usage', 'turn.ended'],
    );
    assert.deepEqual(events.filter((event) => event.type === 'usage'), [{ type: 'usage', model: 'm', inputTokens: 200, outputTokens: 55, contextUsedPct: null }]);
    assert.deepEqual(events.at(-1), { type: 'turn.ended', reason: 'completed' });
    assert.equal(session.alive, true);
  });

  it('回合没有在跑时来的结束信号不产生回合结束事件', () => {
    const { session, events } = rig();
    session.handle(succeeded());
    session.handle(ev('session.execution.interrupted', { sessionID: SESSION, reason: 'user' }));
    assert.deepEqual(events, []);
  });

  it('不是这个会话的文字和回合进展不冒充主线程', () => {
    const { session, events } = rig();
    session.handle(started(CHILD));
    session.handle(delta('子智能体的话', CHILD));
    session.handle(step({ input: 9, output: 9 }, CHILD));
    session.handle(succeeded(CHILD));
    assert.deepEqual(events, []);
    session.handle(started());
    session.handle(delta('主线程的话'));
    session.handle(succeeded());
    assert.deepEqual(types(events), ['text.delta', 'turn.ended']);
  });

  it('思考过程、每一小步的起止、压缩之类的进展不往前传，也不解读', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.reasoning.delta', { sessionID: SESSION, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Hmm' }));
    session.handle(ev('session.compaction.started', { sessionID: SESSION }));
    session.handle(ev('session.inbox.enqueued', { sessionID: SESSION, inboxID: 'msg_9' }));
    session.handle(ev('some.event.from.the.future', { sessionID: SESSION }));
    session.handle(succeeded());
    assert.deepEqual(types(events), ['turn.ended']);
  });
});

describe('FR-USE-01、09 按模型结算步骤用量', () => {
  const begin = (message: string, model: string, sessionID = SESSION) =>
    ev('session.step.started', { sessionID, assistantMessageID: message, model: { providerID: 'fake', id: model } });
  const measured = (id: string | null, message: string, sessionID = SESSION): ServerEvent => ({
    ...ev('session.step.ended', {
      sessionID, assistantMessageID: message,
      tokens: { input: 9, output: 3, reasoning: 1, cache: { read: 5, write: 2 } },
    }),
    id,
  });

  it('缓存已含于输入，推理已含于输出，同一事件的重放只记一次，不同步骤计数相同仍须分别计入', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(begin('msg', 'alpha'));
    session.handle(begin('msg', 'child-model', CHILD));
    session.handle(measured('a', 'msg', CHILD));
    session.handle(measured('a', 'msg'));
    session.handle(measured('b', 'msg'));
    session.handle(measured('a', 'msg'));
    session.handle(succeeded());
    session.handle(succeeded());
    session.handle(started());
    session.handle(measured('b', 'msg'));
    session.handle(succeeded());
    assert.deepEqual(events.filter(event => event.type === 'usage'), [
      { type: 'usage', model: 'alpha', inputTokens: 32, outputTokens: 8, cachedTokens: 10, cacheWriteTokens: 4, contextUsedPct: null },
    ]);
  });

  it('交错到达的不同模型按消息归属，失败步骤保留真实用量，缺少模型和事件编号时不猜测', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(begin('m1', 'alpha'));
    session.handle(begin('m2', 'beta'));
    session.handle(measured('a', 'm1'));
    session.handle({ ...measured('b', 'm2'), type: 'session.step.failed' });
    session.handle(ev('session.execution.failed', { sessionID: SESSION, error: { message: '失败了' } }));
    session.handle(started());
    session.handle(measured(null, 'm1'));
    session.handle(measured(null, 'm1'));
    session.handle(succeeded());
    assert.deepEqual(events.filter(event => event.type === 'usage'), [
      { type: 'usage', model: 'alpha', inputTokens: 16, outputTokens: 4, cachedTokens: 5, cacheWriteTokens: 2, contextUsedPct: null },
      { type: 'usage', model: 'beta', inputTokens: 16, outputTokens: 4, cachedTokens: 5, cacheWriteTokens: 2, contextUsedPct: null },
      { type: 'usage', inputTokens: 32, outputTokens: 8, cachedTokens: 10, cacheWriteTokens: 4, contextUsedPct: null },
    ]);
  });
});

describe('工具调用', () => {
  const call = {
    sessionID: SESSION,
    assistantMessageID: 'msg_1',
    id: 'tool_1',
  };

  it('输入流水开始、开始执行、拿到结果：一次调用一条 tool.call、一条 tool.result', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...call, name: 'shell' }));
    session.handle(ev('session.tool.input.ended', { ...call, text: '{"command":"npm test"}' }));
    session.handle(ev('session.tool.called', { ...call, input: { command: 'npm test' }, executed: true }));
    session.handle(ev('session.tool.success', { ...call, content: [{ type: 'text', text: '1 test passed\nexit 0' }], metadata: { exit: 0 }, executed: true }));
    session.handle(succeeded());
    assert.deepEqual(types(events), ['tool.call', 'tool.result', 'turn.ended']);
    assert.deepEqual(events[0], { type: 'tool.call', callId: 'msg_1:tool_1', name: 'shell', summary: 'npm test', input: '{"command":"npm test"}' });
    assert.deepEqual(events[1], {
      type: 'tool.result',
      callId: 'msg_1:tool_1',
      ok: true,
      summary: '1 test passed',
      outputPreview: '1 test passed\nexit 0',
    });
  });

  it('工具失败：ok 为 false，原因是提供方的原话；被中断的另说', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...call, name: 'shell' }));
    session.handle(ev('session.tool.called', { ...call, input: { command: 'npm test' }, executed: true }));
    session.handle(ev('session.tool.failed', { ...call, error: { type: 'command_error', message: 'exit 1' }, executed: true }));
    session.handle(ev('session.tool.input.started', { ...call, id: 'tool_2', name: 'edit' }));
    session.handle(ev('session.tool.called', { ...call, id: 'tool_2', input: { filePath: '/w/a.ts' }, executed: true }));
    session.handle(ev('session.tool.failed', { ...call, id: 'tool_2', error: { type: 'aborted', message: 'aborted' }, executed: false }));
    session.handle(succeeded());
    assert.deepEqual(
      events.flatMap((event) => (event.type === 'tool.result' ? [[event.ok, event.summary, event.callId]] : [])),
      [
        [false, 'exit 1（类型 command_error）', 'msg_1:tool_1'],
        [false, '被打断，没有做完', 'msg_1:tool_2'],
      ],
    );
  });

  it('开始执行时才给输入的版本：输入取 input.ended 的全文', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...call, name: 'shell' }));
    session.handle(ev('session.tool.input.ended', { ...call, text: '{"command":"ls"}' }));
    session.handle(ev('session.tool.called', { ...call, executed: true }));
    session.handle(succeeded());
    const callEvent = events[0];
    assert.ok(callEvent?.type === 'tool.call');
    assert.deepEqual([callEvent.summary, callEvent.input], ['ls', '{"command":"ls"}']);
  });

  it('没见它开始就有了结果（事件流断过）：先补上调用，结果才有所指', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...call, name: 'glob' }));
    session.handle(ev('session.tool.success', { ...call, content: [{ type: 'file', uri: 'file:///x.png', mime: 'image/png', name: 'x.png' }], executed: true }));
    session.handle(succeeded());
    assert.deepEqual(types(events), ['tool.call', 'tool.result', 'turn.ended']);
    assert.deepEqual(events[1], { type: 'tool.result', callId: 'msg_1:tool_1', ok: true, summary: '[文件 x.png]', outputPreview: '[文件 x.png]' });
  });

  it('回合结束时关闭没有结果的调用，不虚构失败或成功（FR-PRV-06）', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...call, name: 'shell' }));
    session.handle(ev('session.tool.called', { ...call, input: { command: 'sleep 600' }, executed: true }));
    session.handle(ev('session.execution.interrupted', { sessionID: SESSION, reason: 'user' }));
    assert.deepEqual(types(events), ['tool.call', 'tool.closed', 'turn.ended']);
    assert.deepEqual(events[1], { type: 'tool.closed', callId: 'msg_1:tool_1', reason: 'interrupted' });
    assert.deepEqual(events[2], { type: 'turn.ended', reason: 'interrupted' });
  });
});

describe('审批（FR-PRM-01、03、05）', () => {
  it('提供方来问：把原话、选项、哪个是放行都交给上层', () => {
    const { session, events } = rig();
    session.handle(asked('per_1', 'shell', ['npm test'], ['npm test']));
    assert.deepEqual(events, [
      {
        type: 'permission.request',
        requestId: 'per_1',
        summary: 'shell：npm test',
        options: [
          { id: 'once', label: '允许这一次' },
          { id: 'always', label: '总是允许（OpenCode 会记住，同一工作区的会话都生效）' },
          { id: 'reject', label: '拒绝' },
        ],
        kind: 'command',
        agentName: null,
        detail: { command: null, paths: null },
        optionOutcomes: { once: 'allow', always: 'allow', reject: 'deny' },
      },
    ]);
  });

  it('改文件的请求带上路径；认不准类别的请求不乱猜', () => {
    const { session, events } = rig();
    session.handle(asked('per_2', 'edit', ['/w/a.ts']));
    session.handle(asked('per_3', 'some_mcp_tool', ['/w/a.ts']));
    assert.deepEqual(
      events.flatMap((event) => (event.type === 'permission.request' ? [[event.kind, event.detail?.paths, event.options.map((option) => option.id)]] : [])),
      [
        ['fileEdit', ['/w/a.ts'], ['once', 'reject']],
        ['other', null, ['once', 'reject']],
      ],
    );
  });

  it('答复：选项标识原样送回提供方；拒绝时带上说明', async () => {
    const { session, api } = rig();
    session.handle(asked('per_1', 'shell', ['npm test'], ['npm test']));
    session.handle(asked('per_2', 'edit', ['/w/a.ts']));
    session.handle(asked('per_3', 'shell', ['ls']));
    session.respond('per_1', { optionId: 'once' });
    session.respond('per_2', { optionId: 'always' });
    session.respond('per_3', { optionId: 'reject' });
    await tick();
    assert.deepEqual(api.replies, [
      { sessionId: SESSION, requestId: 'per_1', decision: 'once', message: null },
      { sessionId: SESSION, requestId: 'per_2', decision: 'always', message: null },
      { sessionId: SESSION, requestId: 'per_3', decision: 'reject', message: '用户拒绝了这次 shell 请求（ls）。不要原样重试；跳过它继续，或者问用户怎么办。' },
    ]);
  });

  it('审批未决时直接输入文字，等价于“拒绝并给出反馈”，反馈原样交给智能体（FR-PRM-05）', async () => {
    const { session, api } = rig();
    session.handle(asked('per_1', 'edit', ['/w/a.ts']));
    session.respond('per_1', { text: '先别动这个文件' });
    await tick();
    assert.equal(api.replies[0]?.decision, 'reject');
    assert.match(api.replies[0]?.message ?? '', /并说明：“先别动这个文件”/);
  });

  it('不认识的选项、已经结束的会话：明确报错，不假装答了', async () => {
    const { session, api } = rig();
    session.handle(asked('per_1', 'shell', ['npm test']));
    assert.throws(() => session.respond('per_1', { optionId: 'yolo' }), /这个选项不在请求里/);
    session.finish({ exitCode: 0, signal: null });
    assert.throws(() => session.respond('per_1', { optionId: 'once' }), /会话已经结束/);
    assert.deepEqual(api.replies, []);
  });

  it('答复送不出去时写成一条错误，不悄悄丢掉', async () => {
    const failing: SessionApi = {
      prompt: async () => {},
      interrupt: async () => true,
      replyPermission: async () => {
        throw new Error('HTTP 404（PermissionNotFoundError）');
      },
    };
    const events2: ProviderEvent[] = [];
    const other = new OpenCodeSession({ emit: (event) => events2.push(event), api: failing });
    other.ready(SESSION);
    other.handle(asked('per_1', 'shell', ['npm test']));
    other.respond('per_1', { optionId: 'once' });
    await tick();
    assert.equal(events2.at(-1)?.type, 'error');
    assert.match((events2.at(-1) as { message: string }).message, /答复没有送到 OpenCode：HTTP 404/);
  });

  it('提供方说这条请求已经有人答了：不再替它留着', async () => {
    const { session, api } = rig();
    session.handle(asked('per_1', 'shell', ['npm test']));
    session.handle(ev('permission.replied', { sessionID: SESSION, requestID: 'per_1', reply: 'reject' }));
    // 答复照样发出去（上层可能还没知道）；但拒绝时已经没有原话可以引用。
    session.respond('per_1', { text: '不要' });
    await tick();
    assert.equal(api.replies[0]?.decision, 'reject');
    assert.match(api.replies[0]?.message ?? '', /用户拒绝了这次请求/);
  });
});

it('FR-INB-03 命令只从相同会话、消息及工具取得。工具编号复用时保持原始语句和空格', () => {
  const { session, events } = rig();
  session.handle(started());
  const id = 'reused';
  const first = 'echo hello';
  const second = 'printf "%s" "a  b" && pwd';
  for (const [messageID, command] of [['one', first], ['two', second]]) {
    const call = { id, sessionID: SESSION, assistantMessageID: messageID };
    session.handle(ev('session.tool.input.started', { ...call, name: 'shell' }));
    session.handle(ev('session.tool.called', { ...call, input: { command }, executed: false }));
  }
  const ask = (request: string, messageID: string, sessionID = SESSION) => session.handle(ev('permission.asked', {
    sessionID, id: request, action: 'shell', resources: ['printf *'], source: { type: 'tool', messageID, id },
  }));
  ask('p1', 'two');
  ask('p2', 'one');
  ask('p3', 'missing');
  ask('p4', 'two', CHILD);
  session.handle(ev('session.tool.failed', { sessionID: SESSION, assistantMessageID: 'two', id }));
  ask('p5', 'two');
  assert.deepEqual(events.filter(e => e.type === 'permission.request').map(e => e.detail?.command),
    [[second], [first], null, null, null]);
  session.handle(succeeded());
  assert.deepEqual(events.filter(e => e.type === 'tool.result').map(e => [e.callId, e.ok]), [['two:reused', false]]);
  assert.deepEqual(events.filter(e => e.type === 'tool.closed'), [{ type: 'tool.closed', callId: 'one:reused', reason: 'completed' }]);
});

describe('子智能体的审批请求（FR-PRM-04）', () => {
  it('子智能体提的权限请求出现在父线程里，并标明是谁提的；答复送回那个子会话', async () => {
    const { session, events, api } = rig();
    session.handle(started());
    session.handle(ev('session.tool.input.started', { sessionID: SESSION, assistantMessageID: 'msg_1', id: 'tool_sub', name: 'subagent' }));
    session.handle(
      ev('session.tool.called', {
        sessionID: SESSION,
        assistantMessageID: 'msg_1',
        id: 'tool_sub',
        input: { agent: 'reviewer', description: 'review the change', prompt: 'Review it.' },
        executed: true,
      }),
    );
    session.handle(ev('session.tool.progress', { sessionID: SESSION, assistantMessageID: 'msg_1', id: 'tool_sub', metadata: { sessionID: CHILD } }));
    session.handle(asked('per_c1', 'shell', ['git diff'], [], CHILD));
    const request = events.find((event) => event.type === 'permission.request');
    assert.deepEqual([request?.agentName, request?.kind], ['reviewer', 'command']);
    session.respond('per_c1', { optionId: 'once' });
    await tick();
    assert.deepEqual(api.replies, [{ sessionId: CHILD, requestId: 'per_c1', decision: 'once', message: null }]);
    session.handle(ev('session.tool.success', { sessionID: SESSION, assistantMessageID: 'msg_1', id: 'tool_sub', content: [] }));
    session.handle(succeeded());
    assert.deepEqual(events.filter(e => e.type.startsWith('background.')), [
      { type: 'background.started', taskId: CHILD, name: 'reviewer', scope: 'turn', nativeAgent: true },
      { type: 'background.ended', taskId: CHILD },
    ]);
  });

  it('FR-PRV-06 子智能体进度重复和父回合异常退出只记录一次开始、一次未确认', () => {
    const { session, events } = rig();
    const tool = { sessionID: SESSION, assistantMessageID: 'm', id: 'sub' };
    session.handle(started());
    session.handle(ev('session.tool.input.started', { ...tool, name: 'subagent' }));
    session.handle(ev('session.tool.called', { ...tool, input: { agent: 'reviewer' }, executed: true }));
    for (let i = 0; i < 2; i++) session.handle(ev('session.tool.progress', { ...tool, metadata: { sessionID: CHILD } }));
    session.finish({ exitCode: 1, signal: null });
    assert.deepEqual(events.filter(e => e.type.startsWith('background.')), [
      { type: 'background.started', taskId: CHILD, name: 'reviewer', scope: 'turn', nativeAgent: true },
      { type: 'background.ended', taskId: CHILD, outcome: 'unconfirmed' },
    ]);
  });

  it('不知道是哪个子智能体时也标明是子智能体，不当成主线程自己的', () => {
    const { session, events } = rig();
    session.handle(asked('per_x', 'shell', ['ls'], [], 'ses_some_child'));
    assert.equal(events.find((event) => event.type === 'permission.request')?.agentName, '子智能体');
  });
});

describe('停止', () => {
  it('请求打断之后，收到提供方的中断事件按中断收尾', async () => {
    const { session, events, api } = rig();
    session.handle(started());
    session.interrupt();
    session.interrupt();
    session.handle(ev('session.execution.interrupted', { sessionID: SESSION, reason: 'user' }));
    assert.deepEqual(api.interrupts, [SESSION], '已经请求过打断，再按一次不重复发');
    await tick();
    assert.deepEqual(events, [{ type: 'turn.ended', reason: 'interrupted' }]);
  });

  it('停止请求还没有响应时，真实完成事件优先', () => {
    const { session, events } = rig();
    session.handle(started());
    session.interrupt();
    session.handle(succeeded());
    assert.deepEqual(events, [{ type: 'turn.ended', reason: 'completed' }]);
  });

  it('没有在跑的回合不发起打断；服务说当时没东西可打断，就照“做完”算', async () => {
    const { session, events, api } = rig();
    session.interrupt();
    assert.deepEqual(api.interrupts, [], '没有在跑的回合，不发起打断');
    const events2: ProviderEvent[] = [];
    const quiet: SessionApi = {
      prompt: async () => {},
      interrupt: async () => false,
      replyPermission: async () => {},
    };
    const other = new OpenCodeSession({ emit: (event) => events2.push(event), api: quiet });
    other.ready(SESSION);
    events2.length = 0;
    other.handle(started());
    other.interrupt();
    await tick();
    other.handle(succeeded());
    assert.deepEqual(events, []);
    assert.deepEqual(events2, [{ type: 'turn.ended', reason: 'completed' }], '服务说当时没有在跑的东西：照做完算');
  });

  it('服务报来的打断原因不是用户时，写明原因', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.execution.interrupted', { sessionID: SESSION, reason: 'inactivity' }));
    assert.deepEqual(events, [{ type: 'turn.ended', reason: 'interrupted', message: '这一轮被打断了（inactivity）' }]);
  });
});

describe('出错、限流与表单', () => {
  it('这一轮执行失败：原因作为一条错误留下，回合按出错结束（FR-PRV-06）', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(
      ev('session.execution.failed', {
        sessionID: SESSION,
        error: { type: 'provider_error', message: 'The model provider returned HTTP 500', status: 500, response: { body: 'upstream exploded' } },
      }),
    );
    const message = 'The model provider returned HTTP 500（类型 provider_error，HTTP 500）';
    assert.deepEqual(events, [{ type: 'turn.ended', reason: 'error', message }]);
  });

  it('FR-PRV-07 网络自动重试不算限流。明确的 429 即使没有恢复时间也独立上报', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.retry.scheduled', { sessionID: SESSION, at: 1_700_000_040_000, error: { type: 'network', retryAfterMs: 10 } }));
    session.handle(ev('session.execution.failed', { sessionID: SESSION, error: { status: 429, type: 'provider_error', message: 'Busy' } }));
    assert.deepEqual(types(events), ['error', 'rateLimited', 'turn.ended']);
    assert.deepEqual(events[1], { type: 'rateLimited', resetAt: null });
  });

  it('限流后自动重试：提供方说了重试时间，就是额度恢复的时间（FR-PRV-07）', () => {
    const { session, events } = rig();
    const at = 1_700_000_030_000;
    session.handle(started());
    session.handle(ev('session.retry.scheduled', { sessionID: SESSION, assistantMessageID: 'msg_1', attempt: 1, at, error: { type: 'rate_limit_error', message: 'Too many requests' } }));
    assert.deepEqual(events, [{ type: 'rateLimited', resetAt: at }]);
  });

  it('只给了“多久之后重试”，按事件时间推算；什么都没给就当一条错误写明', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(ev('session.retry.scheduled', { sessionID: SESSION, assistantMessageID: 'msg_1', attempt: 2, at: 5, error: { type: 'overloaded', message: 'busy', retryAfterMs: 3000 } }));
    session.handle(ev('session.retry.scheduled', { sessionID: SESSION, assistantMessageID: 'msg_1', attempt: 3, at: 5, error: { type: 'network', message: 'socket hang up' } }));
    assert.deepEqual(events, [
      { type: 'rateLimited', resetAt: 1_700_000_003_000 },
      { type: 'error', message: 'OpenCode 过一会儿会自动重试（第 3 次）：socket hang up（类型 network）' },
    ]);
  });

  it('OpenCode 弹出表单：这个驱动代答不了，如实说出来', () => {
    const { session, events } = rig();
    session.handle(ev('form.created', { form: { id: 'frm_1', sessionID: SESSION, title: 'Pick one', fields: [] } }));
    assert.equal(events[0]?.type, 'error');
    assert.match((events[0] as { message: string }).message, /表单「Pick one」/);
  });
});

describe('输入', () => {
  it('就绪后发送首条消息。启动事件到达前的两条引导按顺序追加到同一轮', async () => {
    const api = new RecordingApi();
    const events: ProviderEvent[] = [];
    const session = new OpenCodeSession({ emit: (event) => events.push(event), api });
    session.write('第一条');
    session.write('第二条');
    assert.equal(api.prompts.length, 0);
    session.ready(SESSION);
    session.write('第三条');
    await tick();
    assert.deepEqual(events, [{ type: 'session.ready', sessionId: SESSION }]);
    assert.deepEqual(api.prompts.map(p => p.text), ['第一条']);
    session.handle(started());
    assert.deepEqual(
      api.prompts.map((item) => [item.text, item.delivery]),
      [
        ['第一条', null],
        ['第二条', 'steer'],
        ['第三条', 'steer'],
      ],
    );
  });

  it('回合进行中发来的是插话：标成 steer，而不是另起一轮（FR-THR-12）', async () => {
    const { session, api } = rig();
    session.handle(started());
    session.write('顺便看一下 b.ts');
    await tick();
    assert.deepEqual(api.prompts, [{ sessionId: SESSION, text: '顺便看一下 b.ts', delivery: 'steer' }]);
  });

  it('消息送不出去时写成一条错误，带上没送出去的那句话', async () => {
    const { session, events, api } = rig();
    api.failPrompt = new OpenCodeApiError('发送消息：OpenCode 服务返回 HTTP 409', 409, null);
    assert.equal((await session.writeWithReceipt('你好')).state, 'failed');
    await tick();
    assert.equal(events[0]?.type, 'error');
    assert.match((events[0] as { message: string }).message, /消息没有送到 OpenCode：.*409.*“你好”/);
  });

  it('结束会话之后再写就报错', () => {
    const { session } = rig();
    session.finish({ exitCode: 0, signal: null });
    assert.equal(session.alive, false);
    assert.throws(() => session.write('还有话'), /会话已经结束/);
  });
});

describe('服务进程结束时的收尾（FR-PRV-06）', () => {
  it('回合还在跑时服务自己退了：回合按出错结束，未决的工具调用和请求一并收尾', () => {
    const { session, events } = rig();
    session.handle(started());
    session.handle(asked('per_1', 'shell', ['rm -rf build']));
    session.handle(ev('session.tool.input.started', { sessionID: SESSION, assistantMessageID: 'msg_1', id: 'tool_1', name: 'shell' }));
    session.handle(ev('session.tool.called', { sessionID: SESSION, assistantMessageID: 'msg_1', id: 'tool_1', input: { command: 'sleep 9' }, executed: true }));
    session.handle(step({ input: 10, output: 5 }));
    session.finish({ exitCode: 3, signal: null, error: 'OpenCode 服务退出了（3）：boom' });
    assert.deepEqual(types(events), ['permission.request', 'tool.call', 'tool.closed', 'usage', 'turn.ended', 'exited']);
    assert.deepEqual(events.at(2), { type: 'tool.closed', callId: 'msg_1:tool_1', reason: 'error' });
    assert.deepEqual(events.at(-2), { type: 'turn.ended', reason: 'error', message: 'OpenCode 服务退出了（3）：boom' });
    assert.deepEqual(events.at(-1), { type: 'exited', exitCode: 3, signal: null });
  });

  it('是我们结束会话的：回合算被打断，不算出错', () => {
    const { session, events } = rig();
    let stopped = 0;
    const controlled = new OpenCodeSession({ emit: (event) => events.push(event), api: new RecordingApi(), onKill: () => (stopped += 1) });
    controlled.ready(SESSION);
    events.length = 0;
    controlled.handle(started());
    controlled.kill();
    controlled.kill();
    assert.equal(stopped, 1, '只结束一次');
    controlled.finish({ exitCode: -1, signal: 15 });
    assert.deepEqual(events, [{ type: 'turn.ended', reason: 'interrupted' }, { type: 'exited', exitCode: -1, signal: 15 }]);
  });

  it('被信号杀死时带上信号编号', () => {
    const { session, events } = rig();
    session.finish({ exitCode: -1, signal: 9, error: 'OpenCode 服务退出了（SIGKILL）' });
    assert.deepEqual(events, [{ type: 'error', message: 'OpenCode 服务退出了（SIGKILL）' }, { type: 'exited', exitCode: -1, signal: 9 }]);
  });

  it('没能启动时排着的输入如实说没送到', () => {
    const events: ProviderEvent[] = [];
    const session = new OpenCodeSession({ emit: (event) => events.push(event), api: new RecordingApi() });
    session.write('一');
    session.write('二');
    session.finish({ exitCode: -1, signal: 15, error: '这台机器上的 OpenCode 是第 1 代' });
    assert.deepEqual(types(events), ['error', 'error', 'exited']);
    assert.match((events[1] as { message: string }).message, /排着等待的 2 条输入没有送达/);
  });
});

describe('事件流重连后的补报', () => {
  it('补查期间进入新回合，迟到的结果和审批都不能覆盖新会话状态', async () => {
    const { session, events } = rig();
    session.handle(started());
    const check = session.reconcile({
      execution: async () => 'failed',
      pendingPermissions: async () => [{ id: 'old', sessionID: SESSION, action: 'shell', resources: ['pwd'] }],
    }, '/work', new AbortController().signal);
    session.handle(succeeded());
    session.handle(started());
    session.handle(asked('new', 'edit', ['/work/new']));
    await check;
    assert.deepEqual(types(events), ['turn.ended', 'permission.request']);
    assert.equal(events.find(e => e.type === 'permission.request')?.requestId, 'new');
  });

  it('旧审批列表不能复活刚回答的请求，也不能撤回补查进行中新到的请求', async () => {
    const { session, events } = rig();
    session.handle(started());
    const one = asked('one', 'shell', ['pwd']);
    session.handle(one);
    const check = session.reconcile({
      execution: async () => 'running',
      pendingPermissions: async () => [one.data],
    }, '/work', new AbortController().signal);
    session.respond('one', { optionId: 'reject' });
    session.handle(asked('two', 'edit', ['/work/new']));
    await check;
    assert.deepEqual(types(events), ['permission.request', 'permission.request']);
    assert.deepEqual(events.filter(e => e.type === 'permission.request').map(e => e.requestId), ['one', 'two']);
  });

  it('打断先于执行开始，只按一次且丢弃未投递的引导', async () => {
    const { session, api } = rig();
    await session.writeWithReceipt('先发');
    const followUp = session.writeWithReceipt('不要发');
    session.interrupt();
    await session.reconcile({ execution: async () => 'running', pendingPermissions: async () => [] },
      '/work', new AbortController().signal);
    session.handle(started());
    assert.equal((await followUp).state, 'failed');
    assert.deepEqual(api.prompts.map(item => item.text), ['先发']);
    assert.deepEqual(api.interrupts, [SESSION]);
  });

  it('把还挂着的权限请求再报一遍，断开期间提的请求不会错过', () => {
    const { session, events } = rig();
    session.resyncPermissions([
      { id: 'per_1', sessionID: SESSION, action: 'shell', resources: ['ls'], save: [] },
      { id: 'not-a-request' },
    ]);
    assert.deepEqual(
      events.flatMap((event) => (event.type === 'permission.request' ? [event.requestId] : [])),
      ['per_1'],
    );
  });
});

describe('FR-PRV-05 启动期间的控制', () => {
  it('开始前的打断只在本会话收到真实 started 事件时执行一次，不误伤下一轮', async () => {
    const events: ProviderEvent[] = [];
    const api = new RecordingApi();
    const session = new OpenCodeSession({ emit: event => events.push(event), api });
    session.write('排队中');
    session.interrupt();
    session.ready(SESSION);
    session.interrupt();
    await tick();
    session.handle(ev('session.execution.started', { sessionID: 'another' }));
    assert.deepEqual(api.interrupts, []);
    session.handle(started());
    session.handle(started());
    assert.deepEqual(api.interrupts, [SESSION]);
    session.handle(ev('session.execution.interrupted', { sessionID: SESSION, reason: 'user' }));
    session.write('下一轮');
    session.handle(started());
    session.handle(succeeded());
    await tick();
    assert.deepEqual(api.interrupts, [SESSION]);
    assert.deepEqual(events.filter(e => e.type === 'turn.ended').map(e => e.reason), ['interrupted', 'completed']);
  });

  it('已请求退出时迟到的就绪信号不再发出排队的输入', () => {
    const api = new RecordingApi();
    const session = new OpenCodeSession({ emit() {}, api, onKill() {} });
    session.write('不要再发送');
    session.kill();
    session.ready(SESSION);
    assert.deepEqual(api.prompts, []);
    session.finish({ exitCode: 0, signal: null });
  });

  it('提供方明确拒绝首条输入时结束该轮，插话被拒绝时保留进行中的回合', async () => {
    const { session, events, api } = rig();
    api.failPrompt = new Error('HTTP 409');
    session.write('失败输入');
    await tick();
    assert.deepEqual(types(events), ['error', 'turn.ended']);
    events.length = 0;
    session.handle(started());
    session.write('插话失败');
    await tick();
    assert.deepEqual(types(events), ['error']);
    session.handle(succeeded());
    assert.deepEqual(events.at(-1), { type: 'turn.ended', reason: 'completed' });
  });
});
