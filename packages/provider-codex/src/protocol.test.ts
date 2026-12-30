import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import {
  LineSplitter,
  approvalDecisionOf,
  approvalResult,
  buildInitialize,
  buildInitialized,
  buildThreadResume,
  buildThreadStart,
  buildTurnInterrupt,
  buildTurnStart,
  createNoticeContext,
  itemEvents,
  elicitationContent,
  errorOf,
  isLimitError,
  notificationOf,
  parseLine,
  serverRequestOf,
  type ApprovalRequest,
} from './protocol.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

it('FR-PRV-06 子智能体的状态独立于发起、等待和终止调用，不把任务正文放入显示名', () => {
  const ctx = createNoticeContext();
  const action = { id: 'c1', type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'parent',
    receiverThreadIds: ['a', 'b'], agentsStates: {}, prompt: '原始任务内容' };
  assert.deepEqual(itemEvents({ ...action, status: 'inProgress' }, false, ctx), []);
  const progress = itemEvents({ ...action, status: 'completed', agentsStates: {
    a: { status: 'running', message: '不显示的子任务结果' }, b: { status: 'pendingInit' },
  } }, true, ctx);
  assert.deepEqual(progress, ['a', 'b'].map(taskId => ({ type: 'background.started', taskId, name: '子智能体', nativeAgent: true })));
  assert.doesNotMatch(JSON.stringify(progress), /原始任务内容|不显示的子任务结果/);
  const wait = { ...action, tool: 'wait', id: 'w', status: 'completed' };
  assert.deepEqual(itemEvents({ ...wait, agentsStates: { a: { status: 'completed' }, b: { status: 'running' } } }, true, ctx),
    [{ type: 'background.ended', taskId: 'a' }]);
  assert.deepEqual(itemEvents({ ...wait, agentsStates: { b: { status: 'errored' } } }, true, ctx),
    [{ type: 'background.ended', taskId: 'b', outcome: 'failed' }]);
  assert.deepEqual(itemEvents({ ...wait, tool: 'interruptAgent', status: 'interrupted' }, true, ctx), []);
});

/** 读一份脚本夹具：一行一条 codex 发来的消息。这些是照 schema 手写的，不是真实录制的。 */
function fixture(name: string): Record<string, unknown>[] {
  return readFileSync(join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const json = (line: string): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>;

const SUPERVISED = { approvalPolicy: 'untrusted', sandbox: 'workspace-write' } as const;

describe('codex app-server 协议的编解码（FR-PRV-02、13）', () => {
  it('FR-PRV-02 按行切分：分块到达、一次多行、末尾没有换行都能处理；单行超限报错', () => {
    const splitter = new LineSplitter(1000);
    assert.deepEqual(splitter.push('{"a":'), []);
    assert.deepEqual(splitter.push('1}\n{"b":2}\n{"c"'), ['{"a":1}', '{"b":2}']);
    assert.equal(splitter.flush(), '{"c"');
    assert.equal(splitter.flush(), null);
    assert.throws(() => new LineSplitter(8).push('123456789'), /超过 8 字节/);
  });

  it('JSON-RPC：codex 的消息不带 jsonrpc 字段；请求、通知、应答、错误应答都认识；坏行返回 null', () => {
    assert.deepEqual(parseLine('{"id":1,"method":"initialize","params":{}}'), { id: 1, method: 'initialize', params: {} });
    assert.deepEqual(parseLine('{"method":"initialized"}'), { id: undefined, method: 'initialized', params: undefined });
    assert.deepEqual(parseLine('{"jsonrpc":"2.0","id":"x","result":{"turn":{"id":"t"}}}'), { id: 'x', result: { turn: { id: 't' } } });
    assert.deepEqual(parseLine('{"id":3,"error":{"code":-32601,"message":"nope"}}'), { id: 3, error: { code: -32601, message: 'nope', data: undefined } });
    assert.equal(parseLine('not json'), null);
    assert.equal(parseLine('[]'), null);
    assert.equal(parseLine('{"id":null,"result":{}}'), null, '没有标识的应答对不上任何请求');
    assert.equal(parseLine('{"foo":1}'), null);
  });

  it('FR-PRV-02 发出去的形状：握手两步、建线程、续接、开始一轮、中断', () => {
    assert.deepEqual(json(buildInitialize(1, { name: 'marina', version: '0.1.0' })), {
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'marina', version: '0.1.0', title: 'marina' }, capabilities: { experimentalApi: true } },
    });
    assert.deepEqual(json(buildInitialized()), { method: 'initialized' });
    assert.deepEqual(json(buildThreadStart(2, '/tmp/p', SUPERVISED)), {
      id: 2,
      method: 'thread/start',
      params: { cwd: '/tmp/p', approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
    });
    assert.deepEqual(json(buildThreadResume(3, 'thr-9', '/tmp/p', SUPERVISED)), {
      id: 3,
      method: 'thread/resume',
      params: { threadId: 'thr-9', cwd: '/tmp/p', approvalPolicy: 'untrusted', sandbox: 'workspace-write', excludeTurns: true },
    });
    assert.deepEqual(json(buildTurnStart(4, 'thr-9', 'hello')), {
      id: 4,
      method: 'turn/start',
      params: { threadId: 'thr-9', input: [{ type: 'text', text: 'hello' }] },
    });
    assert.deepEqual(json(buildTurnInterrupt(5, 'thr-9', 'turn-2')), { id: 5, method: 'turn/interrupt', params: { threadId: 'thr-9', turnId: 'turn-2' } });
  });

  it('FR-PRM-03 命令审批：新的一组用 approvalId、命令是一个字符串；旧的一组用 callId、命令是数组', () => {
    const modern = serverRequestOf({
      id: 101,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-1', turnId: 'turn-2', itemId: 'item-1', approvalId: 'appr-1', command: 'rm -rf dist', cwd: '/tmp/p', reason: '删除构建产物' },
    });
    assert.deepEqual(modern, {
      kind: 'approval',
      rawId: 101,
      threadId: 'thr-1',
      requestId: 'appr-1',
      category: 'command',
      summary: '删除构建产物',
      command: ['rm -rf dist'],
      paths: null,
      style: 'command',
    });

    const legacy = serverRequestOf({
      id: 'call-1',
      method: 'execCommandApproval',
      params: { conversationId: 'thr-1', callId: 'call-1', command: ['git', 'push'], cwd: '/tmp/p', parsedCmd: [] },
    });
    assert.equal(legacy.kind, 'approval');
    if (legacy.kind === 'approval') {
      assert.deepEqual(
        { requestId: legacy.requestId, command: legacy.command, summary: legacy.summary, style: legacy.style, threadId: legacy.threadId },
        { requestId: 'call-1', command: ['git', 'push'], summary: '运行命令', style: 'legacyCommand', threadId: 'thr-1' },
      );
    }
    assert.equal(
      serverRequestOf({ id: 1, method: 'item/commandExecution/requestApproval', params: { itemId: 'x' } }).kind,
      'unsupported',
      '没有命令的审批请求交不到人手上',
    );
  });

  it('FR-PRM-03 文件审批：新协议不带文件名，用之前看到的文件修改项补上；旧协议的 fileChanges 是路径到改动的映射', () => {
    const context = createNoticeContext();
    context.fileChanges.set('item-file-1', ['src/a.ts', 'src/b.ts']);
    const modern = serverRequestOf({ id: 102, method: 'item/fileChange/requestApproval', params: { threadId: 'thr-1', itemId: 'item-file-1' } }, context);
    assert.equal(modern.kind, 'approval');
    if (modern.kind === 'approval') {
      assert.deepEqual(
        { category: modern.category, paths: modern.paths, summary: modern.summary, command: modern.command, style: modern.style },
        { category: 'fileEdit', paths: ['src/a.ts', 'src/b.ts'], summary: '修改 2 个文件：src/a.ts、src/b.ts', command: null, style: 'fileChange' },
      );
    }

    const legacy = serverRequestOf({
      id: 7,
      method: 'applyPatchApproval',
      params: { conversationId: 'thr-1', callId: 'patch-1', fileChanges: { 'src/c.ts': { type: 'add', content: 'x' } }, reason: '写一个新文件' },
    });
    assert.equal(legacy.kind, 'approval');
    if (legacy.kind === 'approval') {
      assert.deepEqual({ requestId: legacy.requestId, paths: legacy.paths, summary: legacy.summary, style: legacy.style }, { requestId: 'patch-1', paths: ['src/c.ts'], summary: '写一个新文件', style: 'legacyPatch' });
    }
  });

  it('FR-PRM-03 审批的决定：三种之一；新旧两套说法不一样，旧式的拒绝能带一句话', () => {
    assert.equal(approvalDecisionOf('accept'), 'accept');
    assert.equal(approvalDecisionOf('acceptForSession'), 'acceptForSession');
    assert.equal(approvalDecisionOf('decline'), 'decline');
    assert.equal(approvalDecisionOf('cancel'), null, '中止整轮不在卡片上，用线程的停止');

    const modern: ApprovalRequest = { kind: 'approval', rawId: 1, threadId: 't', requestId: 'r', category: 'command', summary: 's', command: null, paths: null, style: 'command' };
    assert.deepEqual(approvalResult(modern, 'accept', null), { decision: 'accept' });
    assert.deepEqual(approvalResult(modern, 'decline', '别这样'), { decision: 'decline' }, '新式的拒绝带不了话');
    const legacy: ApprovalRequest = { ...modern, style: 'legacyPatch' };
    assert.deepEqual(approvalResult(legacy, 'accept', null), { decision: 'approved' });
    assert.deepEqual(approvalResult(legacy, 'acceptForSession', null), { decision: 'approved_for_session' });
    assert.deepEqual(approvalResult(legacy, 'decline', '别删这个文件'), { decision: { denied: { rejection: '别删这个文件' } } });
  });

  it('FR-INB-11 向用户提问：一题一卡，选项的标识就是选项的名字；一次几题由会话逐题出示', () => {
    const request = serverRequestOf({
      id: 103,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr-1',
        itemId: 'item-ask-1',
        isBlocking: true,
        questions: [
          { id: 'manager', header: '包管理器', question: '用哪个？', isOther: true, options: [{ label: 'npm', description: '最常见' }, { label: 'pnpm' }] },
          { id: 'note', header: '备注', question: '还有什么？' },
        ],
      },
    });
    assert.equal(request.kind, 'userInput');
    if (request.kind === 'userInput') {
      assert.equal(request.requestId, 'item-ask-1');
      assert.deepEqual(request.questions, [
        { id: 'manager', header: '包管理器', text: '用哪个？', options: [
          { id: 'npm', label: 'npm：最常见' },
          { id: 'pnpm', label: 'pnpm' },
        ], isOther: true },
        { id: 'note', header: '备注', text: '还有什么？', options: null, isOther: false },
      ]);
    }
    assert.equal(serverRequestOf({ id: 1, method: 'item/tool/requestUserInput', params: { itemId: 'a', questions: [] } }).kind, 'unsupported');
  });

  it('FR-SEC-15 MCP 的表单请求：只接得住单个不涉密的文本项；要密码、要开网页、一次多项的都婉拒', () => {
    const form = (properties: Record<string, unknown>, required?: string[]) => ({ serverName: 'docs', threadId: 'thr-1', mode: 'form', message: '填一下', requestedSchema: { type: 'object', properties, ...(required === undefined ? {} : { required }) } });
    const single = serverRequestOf({ id: 104, method: 'mcpServer/elicitation/request', params: form({ site: { type: 'string' } }, ['site']) });
    assert.equal(single.kind, 'elicitation');
    if (single.kind === 'elicitation') assert.deepEqual({ requestId: single.requestId, text: single.text, question: single.question }, { requestId: '104', text: '填一下', question: { mode: 'text', field: 'site' } });

    const choice = serverRequestOf({ id: 1, method: 'mcpServer/elicitation/request', params: form({ pick: { type: 'string', enum: ['a', 'b'] } }) });
    assert.equal(choice.kind, 'elicitation');
    if (choice.kind === 'elicitation' && choice.question.mode === 'choice') assert.deepEqual(choice.question.options, [{ id: 'a', label: 'a' }, { id: 'b', label: 'b' }]);

    assert.equal(serverRequestOf({ id: 2, method: 'mcpServer/elicitation/request', params: form({ token: { type: 'string', format: 'password' } }) }).kind, 'unsupported');
    assert.equal(serverRequestOf({ id: 3, method: 'mcpServer/elicitation/request', params: form({ a: { type: 'string' }, b: { type: 'string' } }) }).kind, 'unsupported');
    const url = serverRequestOf({ id: 105, method: 'mcpServer/elicitation/request', params: { serverName: 'docs', threadId: 'thr-1', mode: 'url', elicitationId: 'el-1', message: '去网页里授权', url: 'https://example.com' } });
    assert.equal(url.kind, 'unsupported');
    if (url.kind === 'unsupported') assert.match(url.message, /不打开网页/);

    assert.deepEqual(elicitationContent({ mode: 'text', field: 'site' }, { text: 'docs.example' }), { site: 'docs.example' });
    assert.deepEqual(elicitationContent({ mode: 'choice', field: 'pick', options: [{ id: 'a', label: 'a' }] }, { optionId: 'a' }), { pick: 'a' });
    assert.throws(() => elicitationContent({ mode: 'choice', field: 'pick', options: [{ id: 'a', label: 'a' }] }, { optionId: 'z' }), /不在问题里/);
  });

  it('平台红线：codex 要 Ruddan 刷新登录令牌、做设备证明时如实拒绝，不碰任何凭据', () => {
    const refresh = serverRequestOf({ id: 106, method: 'account/chatgptAuthTokens/refresh', params: { conversationId: 'thr-1' } });
    assert.equal(refresh.kind, 'unsupported');
    if (refresh.kind === 'unsupported') assert.match(refresh.message, /不读取、不转发任何凭据/);
    assert.equal(serverRequestOf({ id: 1, method: 'attestation/generate', params: {} }).kind, 'unsupported');
    assert.equal(serverRequestOf({ id: 2, method: 'some/newMethod', params: {} }).kind, 'unsupported');
  });
});

describe('把 codex 的通知翻译成提供方事件（FR-PRV-04、06）', () => {
  it('FR-PRV-04 回放一轮对话：工具调用与结果、文本增量、用量、回合结束；流过的消息不重复发全文', () => {
    const context = createNoticeContext();
    const events: ProviderEvent[] = [];
    const signals: string[] = [];
    for (const message of fixture('scripted-turn.ndjson')) {
      const signal = notificationOf(String(message.method), message.params, context);
      if (signal.kind === 'events') events.push(...signal.events);
      else if (signal.kind === 'turn-ended') signals.push(`${signal.turnId}:${signal.status}:${signal.error}`);
      else signals.push(signal.kind);
    }
    // 回合开始记一笔；命令的原始输出流（outputDelta）不往前传。
    assert.deepEqual(signals, ['thread-started', 'turn-started', 'ignore', 'turn-1:completed:null']);

    assert.deepEqual(
      events.map((event) => event.type),
      ['tool.call', 'tool.result', 'text.delta', 'text.delta', 'text.delta', 'usage'],
    );
    const call = events[0];
    assert.equal(call?.type, 'tool.call');
    if (call?.type === 'tool.call') assert.deepEqual({ callId: call.callId, name: call.name, summary: call.summary, input: call.input }, { callId: 'item-cmd-1', name: 'command', summary: 'npm test', input: 'npm test' });
    const result = events[1];
    assert.equal(result?.type, 'tool.result');
    if (result?.type === 'tool.result') {
      assert.deepEqual({ callId: result.callId, ok: result.ok, preview: result.outputPreview, durationMs: result.durationMs }, { callId: 'item-cmd-1', ok: true, preview: '$ npm test\n3 tests passed\n', durationMs: 400 });
    }
    assert.deepEqual(
      events.filter((event) => event.type === 'text.delta').map((event) => (event.type === 'text.delta' ? event.text : '')),
      ['测试', '都过了。', '还有一处要改。'],
      '逐字流过的那条消息，完成通知里的全文不再发；没流过的那条按全文发',
    );
    assert.deepEqual(events.at(-1), { type: 'usage', inputTokens: 4000, outputTokens: 1000, cachedTokens: 3000, contextUsedPct: 2.5 });
  });

  it('FR-PRV-04 工具结果如实：退出码非零、失败、被拒绝都不算成功；文件修改记下路径，审批时用得上', () => {
    const context = createNoticeContext();
    const failed = notificationOf('item/completed', { threadId: 'thr-1', turnId: 't', item: { id: 'c-1', type: 'commandExecution', command: 'make', status: 'completed', exitCode: 2, aggregatedOutput: 'boom' } }, context);
    assert.equal(failed.kind, 'events');
    if (failed.kind === 'events') assert.deepEqual(failed.events, [{ type: 'tool.result', callId: 'c-1', ok: false, summary: 'make', outputPreview: 'boom', durationMs: null }]);
    const declined = notificationOf('item/completed', { threadId: 'thr-1', turnId: 't', item: { id: 'f-1', type: 'fileChange', status: 'declined', changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '' }] } }, context);
    if (declined.kind === 'events') assert.deepEqual(declined.events, [{ type: 'tool.result', callId: 'f-1', ok: false, summary: '修改 a.ts' }]);

    const started = notificationOf('item/started', { threadId: 'thr-1', turnId: 't', item: { id: 'f-2', type: 'fileChange', status: 'inProgress', changes: [{ path: 'src/a.ts', kind: { type: 'add' }, diff: '' }, { path: 'src/b.ts', kind: { type: 'delete' }, diff: '' }] } }, context);
    assert.equal(started.kind, 'events');
    if (started.kind === 'events') {
      assert.deepEqual(started.events, [{ type: 'tool.call', callId: 'f-2', name: 'fileChange', summary: '修改 2 个文件：src/a.ts、src/b.ts', input: '[{"path":"src/a.ts","kind":{"type":"add"},"diff":""},{"path":"src/b.ts","kind":{"type":"delete"},"diff":""}]' }]);
    }
    assert.deepEqual(context.fileChanges.get('f-2'), ['src/a.ts', 'src/b.ts']);
  });

  it('FR-PRM-04 子智能体：起止落成后台任务的开始与结束，名字与它自己的线程标识记下来', () => {
    const context = createNoticeContext();
    const started = notificationOf('item/started', { threadId: 'thr-1', turnId: 't', item: { id: 's-1', type: 'subAgentActivity', kind: 'started', agentPath: 'reviewer', agentThreadId: 'thr-sub-1' } }, context);
    const interacted = notificationOf('item/completed', { threadId: 'thr-1', turnId: 't', item: { id: 's-1', type: 'subAgentActivity', kind: 'interacted', agentPath: 'reviewer', agentThreadId: 'thr-sub-1' } }, context);
    const done = notificationOf('item/completed', { threadId: 'thr-1', turnId: 't', item: { id: 's-1', type: 'subAgentActivity', kind: 'completed', agentPath: 'reviewer', agentThreadId: 'thr-sub-1' } }, context);
    assert.deepEqual(started, { kind: 'events', events: [{ type: 'background.started', taskId: 'thr-sub-1', name: 'reviewer', nativeAgent: true }] });
    assert.deepEqual(interacted, { kind: 'events', events: [] });
    assert.deepEqual(done, { kind: 'events', events: [{ type: 'background.ended', taskId: 'thr-sub-1' }] });
    assert.equal(context.subagents.get('thr-sub-1'), 'reviewer');
  });

  it('FR-PRV-07 额度与限流：只能看错误里的字样或状态码；重置时间从额度窗口来，秒换成毫秒', () => {
    assert.equal(isLimitError({ message: 'x', codexErrorInfo: 'usageLimitExceeded' }), true);
    assert.equal(isLimitError({ message: 'x', codexErrorInfo: 'rateLimitExceeded' }), true);
    assert.equal(isLimitError({ message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }), true);
    assert.equal(isLimitError({ message: 'Rate limit reached' }), true);
    assert.equal(isLimitError({ message: 'x', codexErrorInfo: 'contextWindowExceeded' }), false);
    assert.equal(isLimitError(null), false);
    assert.equal(errorOf({ message: '出错了', additionalDetails: '详情' }), '出错了（详情）');
    assert.equal(errorOf(null), null);

    const limits = notificationOf('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1900000000 }, secondary: { usedPercent: 40 } } }, createNoticeContext());
    assert.deepEqual(limits, { kind: 'rate-limits', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000_000 }, secondary: { usedPercent: 40, resetsAt: null } });
  });

  it('回合开始、请求被 codex 自己了结、别的通知', () => {
    const context = createNoticeContext();
    assert.deepEqual(notificationOf('turn/started', { threadId: 'thr-1', turn: { id: 'turn-7', status: 'inProgress', items: [] } }, context), { kind: 'turn-started', threadId: 'thr-1', turnId: 'turn-7' });
    assert.deepEqual(notificationOf('serverRequest/resolved', { requestId: 102, threadId: 'thr-1' }, context), { kind: 'request-resolved', requestId: '102' });
    assert.deepEqual(notificationOf('serverRequest/resolved', { requestId: 'abc', threadId: 'thr-1' }, context), { kind: 'request-resolved', requestId: 'abc' });
    assert.deepEqual(notificationOf('thread/status/changed', { threadId: 'thr-1', status: { type: 'idle' } }, context), { kind: 'ignore' });
    assert.deepEqual(notificationOf('item/commandExecution/outputDelta', { threadId: 'thr-1', itemId: 'c', delta: 'x' }, context), { kind: 'ignore' }, '命令的原始输出流不进事件流');
    assert.deepEqual(notificationOf('item/started', { threadId: 'thr-1', item: { id: 'r', type: 'reasoning', summary: [] } }, context), { kind: 'events', events: [] });
    assert.deepEqual(notificationOf('item/completed', { threadId: 'thr-1', turn: {} }, context), { kind: 'ignore' });
  });
});

describe('FR-USE-09 用量快照去重', () => {
  const last = { inputTokens: 40, cachedInputTokens: 30, outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 50 };
  it('只合并同一线程、同一回合的重复累计快照，保留增量相同的不同步骤', () => {
    const context = createNoticeContext();
    const update = (threadId: string, turnId: string, total: object) =>
      notificationOf('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last, total } }, context);
    const first = update('a', '1', { totalTokens: 50 });
    assert.equal(first.kind, 'events');
    assert.deepEqual(update('a', '1', { totalTokens: 100 }), first);
    assert.equal(update('a', '1', { totalTokens: 50 }).kind, 'ignore', '延迟重放的第一步');
    assert.deepEqual(update('b', '1', { totalTokens: 50 }), first);
    assert.deepEqual(update('a', '2', { totalTokens: 50 }), first);
    assert.deepEqual(update('a', '3', { inputTokens: 80, outputTokens: 20 }), first);
    assert.equal(update('a', '3', { inputTokens: 80, outputTokens: 20 }).kind, 'ignore');
  });

  it('累计值缺失、不完整或均为零时，相同的 last 不能证明是同一条', () => {
    const context = createNoticeContext();
    for (const total of [undefined, {}, { totalTokens: 0 }, { inputTokens: 40 }, { totalTokens: -1 }]) {
      const params = { threadId: 'main', turnId: 'one', tokenUsage: { last, total } };
      for (let i = 0; i < 2; i++) {
        const signal = notificationOf('thread/tokenUsage/updated', params, context);
        assert.ok(signal.kind === 'events');
        assert.deepEqual(signal.events, [{ type: 'usage', inputTokens: 40, outputTokens: 10, cachedTokens: 30, contextUsedPct: null }]);
      }
    }
  });
});
