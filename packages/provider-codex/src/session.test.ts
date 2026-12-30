import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { CodexSession } from './session.ts';
import type { Policy } from './protocol.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

/** 读一份脚本夹具：一行一条 codex 发来的消息。这些是照 schema 手写的，不是真实录制的。 */
function fixture(name: string): Record<string, unknown>[] {
  return readFileSync(join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const SUPERVISED: Policy = { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };

interface Kit {
  session: CodexSession;
  events: ProviderEvent[];
  sent: (method: string) => Record<string, unknown>[];
  replies: () => Record<string, unknown>[];
  reply: (id: unknown, result: unknown) => void;
  fail: (id: unknown, code: number, message: string) => void;
  server: (id: number | string, method: string, params: unknown) => void;
  notify: (method: string, params: unknown) => void;
  replay: (name: string) => void;
  givenUp: string[];
}

function make(options: { resumeSessionId?: string; requiredTurnId?: string; policy?: Policy; model?: string } = {}): Kit {
  const raw: string[] = [];
  const events: ProviderEvent[] = [];
  const givenUp: string[] = [];
  const session = new CodexSession({
    emit: (event) => events.push(event),
    sink: { write: (line) => raw.push(line) },
    cwd: '/tmp/proj',
    client: { name: 'test', version: '0.0.0' },
    policy: options.policy ?? SUPERVISED,
    model: options.model ?? null,
    resumeSessionId: options.resumeSessionId ?? null,
    requiredTurnId: options.requiredTurnId,
    onGiveUp: (reason) => givenUp.push(reason),
  });
  const lines = (): Record<string, unknown>[] => raw.map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    session,
    events,
    sent: (method) => lines().filter((line) => line.method === method),
    replies: () => lines().filter((line) => line.method === undefined),
    reply: (id, result) => session.handleLine(JSON.stringify({ id, result })),
    fail: (id, code, message) => session.handleLine(JSON.stringify({ id, error: { code, message } })),
    server: (id, method, params) => session.handleLine(JSON.stringify({ id, method, params })),
    notify: (method, params) => session.handleLine(JSON.stringify({ method, params })),
    replay: (name) => {
      for (const message of fixture(name)) {
        session.handleLine(JSON.stringify(message));
      }
    },
    givenUp,
  };
}

/** 走到“握手完成、线程就绪”。 */
function ready(kit: Kit, threadId = 'thr-1'): void {
  kit.session.start();
  const init = kit.sent('initialize')[0];
  assert.ok(init !== undefined, '先发 initialize');
  kit.reply(init.id, { userAgent: 'fake-codex/0.0.1', platformFamily: 'unix', platformOs: 'macos', codexHome: '/tmp/codex' });
  const thread = [...kit.sent('thread/start'), ...kit.sent('thread/resume')][0];
  assert.ok(thread !== undefined, '握手后建线程');
  kit.reply(thread.id, { thread: { id: threadId } });
}

/** 开始一轮并让 codex 确认。 */
function startTurn(kit: Kit, text: string, turnId = 'turn-1'): void {
  kit.session.write(text);
  const turn = kit.sent('turn/start').at(-1);
  assert.ok(turn !== undefined, '发了 turn/start');
  kit.reply(turn.id, { turn: { id: turnId, status: 'inProgress', items: [] } });
}

const turnEnded = (events: ProviderEvent[]): Extract<ProviderEvent, { type: 'turn.ended' }>[] =>
  events.filter((event): event is Extract<ProviderEvent, { type: 'turn.ended' }> => event.type === 'turn.ended');

const ofType = <T extends ProviderEvent['type']>(events: ProviderEvent[], type: T): Extract<ProviderEvent, { type: T }>[] =>
  events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);

describe('Codex 会话：协议消息与提供方事件的互相翻译（FR-PRV-02、04）', () => {
  it('FR-WS-06 回滚分支丢失、回错会话、回合变化、回合还在运行时不发送，也不新建', async () => {
    for (const issue of ['missing', 'wrong', 'changed', 'pending', 'empty', 'unsupported']) {
      const kit = make({ resumeSessionId: 'fork', requiredTurnId: 'tip' });
      const queued = kit.session.writeWithReceipt('只给恢复后的分支');
      kit.session.start();
      kit.reply(kit.sent('initialize')[0]!.id, {});
      const resume = kit.sent('thread/resume')[0]!;
      if (issue === 'missing') kit.fail(resume.id, -32602, 'missing');
      else kit.reply(resume.id, { thread: { id: issue === 'wrong' ? 'original' : 'fork' } });
      const check = kit.sent('thread/turns/list')[0];
      if (check) {
        if (issue === 'unsupported') kit.fail(check.id, -32601, 'unsupported');
        else kit.reply(check.id, { data: issue === 'empty' ? [] : [
          { id: issue === 'changed' ? 'new-tip' : 'tip', status: issue === 'pending' ? 'inProgress' : 'completed' },
        ] });
      }
      assert.equal(kit.givenUp.length, 1, issue);
      assert.equal((await queued).state, 'failed');
      assert.equal(kit.sent('thread/start').length + kit.sent('turn/start').length, 0);
      assert.equal(ofType(kit.events, 'session.ready').length, 0);
      assert.throws(() => kit.session.write('不能补发'));
    }
  });

  it('FR-WS-06 先核对恢复分支，再等 turn/start 确认。迟到的旧回合不能确认或结束新消息', async () => {
    const kit = make({ resumeSessionId: 'fork', requiredTurnId: 'tip' });
    const queued = kit.session.writeWithReceipt('回滚后追问');
    let delivered = false;
    void queued.then(() => { delivered = true; });
    ready(kit, 'fork');
    assert.equal(kit.session.isReady, false);
    assert.equal(kit.sent('turn/start').length, 0);
    const check = kit.sent('thread/turns/list')[0]!;
    assert.deepEqual(check.params, { threadId: 'fork', itemsView: 'notLoaded', sortDirection: 'desc', limit: 1 });
    kit.reply(check.id, { data: [{ id: 'tip', status: 'completed' }] });
    assert.equal(kit.session.isReady, true);
    assert.equal(kit.sent('turn/start').length, 1);
    kit.notify('turn/started', { threadId: 'fork', turn: { id: 'tip', status: 'inProgress' } });
    kit.notify('turn/completed', { threadId: 'fork', turn: { id: 'tip', status: 'completed' } });
    await Promise.resolve();
    assert.equal(delivered, false);
    assert.deepEqual(turnEnded(kit.events), []);
    kit.reply(kit.sent('turn/start')[0]!.id, { turn: { id: 'new' } });
    assert.deepEqual(await queued, { state: 'sent', detail: null });
    kit.notify('turn/completed', { threadId: 'fork', turn: { id: 'new', status: 'completed' } });
    const next = kit.session.writeWithReceipt('第二条');
    kit.notify('turn/completed', { threadId: 'fork', turn: { id: 'new', status: 'completed' } });
    kit.notify('turn/completed', { threadId: 'fork', turn: { id: 'next', status: 'completed' } });
    assert.deepEqual(turnEnded(kit.events).map(e => e.providerTurnId), ['new', 'next']);
    assert.equal((await next).state, 'sent');
  });

  it('FR-THR-12 区分握手中止、明确拒绝、进程退出未确认与排队未发', async () => {
    const interrupted = make();
    interrupted.session.start();
    const prompt = interrupted.session.writeWithReceipt('未发');
    interrupted.session.interrupt();
    assert.equal((await prompt).state, 'failed');
    assert.equal(interrupted.sent('turn/start').length, 0);
    const kit = make();
    ready(kit);
    const rejected = kit.session.writeWithReceipt('拒绝');
    kit.fail(kit.sent('turn/start')[0]!.id, -32602, 'invalid');
    assert.equal((await rejected).state, 'failed');
    const uncertain = kit.session.writeWithReceipt('已写入');
    const waiting = kit.session.writeWithReceipt('排队');
    kit.session.finish({ exitCode: 1, signal: null });
    assert.equal((await uncertain).state, 'unconfirmed');
    assert.equal((await waiting).state, 'failed');
    assert.equal(kit.sent('turn/start').length, 2);
  });

  it('FR-USE-09 续接时重放上一次的累计用量，只统计本轮确认过的步骤', () => {
    const kit = make({ resumeSessionId: 'thr-1', model: 'local' });
    ready(kit);
    kit.session.write('第二轮');
    const usage = (turnId: string, total: number) => kit.notify('thread/tokenUsage/updated', {
      threadId: 'thr-1', turnId, tokenUsage: {
        last: { inputTokens: 34, outputTokens: 5, cachedInputTokens: 4, totalTokens: 39 }, total: { totalTokens: total },
      },
    });
    usage('prev', 39);
    usage('current', 78);
    assert.deepEqual(ofType(kit.events, 'usage'), []);
    kit.notify('turn/started', { threadId: 'thr-1', turn: { id: 'current', status: 'inProgress' } });
    kit.reply(kit.sent('turn/start')[0]!.id, { turn: { id: 'current', status: 'inProgress' } });
    usage('current', 78);
    usage('prev', 28);
    usage('current', 117);
    const counted = ofType(kit.events, 'usage');
    assert.deepEqual(counted.map(e => [e.inputTokens, e.outputTokens, e.cachedTokens, e.model]),
      [[34, 5, 4, 'local'], [34, 5, 4, 'local']]);
  });

  it('FR-PRV-02 握手两步 → 建线程 → 就绪；就绪前的消息先排着，不丢', () => {
    const kit = make();
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.session.write('先说一句');
    assert.equal(kit.sent('turn/start').length, 0, '线程还没建好，不能开始一轮');

    kit.reply(init.id, { userAgent: 'fake-codex/0.0.1', platformFamily: 'unix', platformOs: 'macos', codexHome: '/tmp/codex' });
    assert.deepEqual(kit.sent('initialized'), [{ method: 'initialized' }], '握手应答之后要通知一声 initialized');
    const thread = kit.sent('thread/start')[0];
    assert.ok(thread !== undefined);
    assert.deepEqual(thread.params, { cwd: '/tmp/proj', approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    kit.reply(thread.id, { thread: { id: 'thr-1' } });

    assert.deepEqual(kit.events[0], { type: 'session.ready', sessionId: 'thr-1' });
    assert.equal(kit.session.serverUserAgent, 'fake-codex/0.0.1');
    const turn = kit.sent('turn/start')[0];
    assert.ok(turn !== undefined, '就绪后把排着的消息发出去');
    assert.deepEqual(turn.params, { threadId: 'thr-1', input: [{ type: 'text', text: '先说一句' }] });
  });

  it('FR-PRV-04 回放一轮对话：工具调用与结果、文本、用量、回合结束；进程还在，可以接着聊', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '跑一下测试');
    kit.replay('scripted-turn.ndjson');

    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'completed' }]);
    assert.deepEqual(
      kit.events.map((event) => event.type),
      ['session.ready', 'tool.call', 'tool.result', 'text.delta', 'text.delta', 'text.delta', 'usage', 'turn.ended'],
    );
    assert.deepEqual(ofType(kit.events, 'usage'), [{ type: 'usage', inputTokens: 4000, outputTokens: 1000, cachedTokens: 3000, contextUsedPct: 2.5 }]);
    assert.equal(kit.session.alive, true);

    startTurn(kit, '再来一轮', 'turn-2');
    assert.equal(kit.sent('turn/start').length, 2);
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-2', status: 'completed', items: [] } });
    assert.equal(turnEnded(kit.events).length, 2);
  });

  it('FR-THR-12 一次只跑一轮：回合进行中的消息排到下一轮；空消息不产生回合', () => {
    const kit = make();
    ready(kit);
    kit.session.write('a');
    kit.session.write('b');
    kit.session.write('   ');
    assert.equal(kit.sent('turn/start').length, 1);

    startTurn(kit, 'a');
    assert.equal(kit.sent('turn/start').length, 1, '这一轮还在跑，b 先排着');
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [] } });
    assert.equal(kit.sent('turn/start').length, 2);
    assert.deepEqual(kit.sent('turn/start')[1]?.params, { threadId: 'thr-1', input: [{ type: 'text', text: 'b' }] });
  });

  it('FR-PRV-04 回合只认自己这一轮：别的轮、别的线程的结束通知不收尾', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-other', status: 'completed', items: [] } });
    kit.notify('turn/completed', { threadId: 'thr-sub', turn: { id: 'turn-1', status: 'completed', items: [] } });
    assert.deepEqual(turnEnded(kit.events), []);
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } });
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'interrupted' }]);
  });

  it('FR-PRM-03 审批：类别、命令、选项含义交给上层；答复原样送回；答错了不销账；重复到达只记一次', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '删东西');
    kit.server(101, 'item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: 'turn-1',
      itemId: 'item-cmd-2',
      approvalId: 'appr-7',
      command: 'rm -rf dist',
      cwd: '/tmp/proj',
      reason: '删除构建产物',
      startedAtMs: 1,
    });
    kit.server(101, 'item/commandExecution/requestApproval', { threadId: 'thr-1', itemId: 'item-cmd-2', approvalId: 'appr-7', command: 'rm -rf dist' });
    const asked = ofType(kit.events, 'permission.request');
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0], {
      type: 'permission.request',
      requestId: 'appr-7',
      summary: '删除构建产物',
      options: [
        { id: 'accept', label: '允许' },
        { id: 'acceptForSession', label: '本次会话内都允许' },
        { id: 'decline', label: '拒绝' },
      ],
      kind: 'command',
      agentName: null,
      detail: { command: ['rm -rf dist'], paths: null },
      optionOutcomes: { accept: 'allow', acceptForSession: 'allow', decline: 'deny' },
    });

    assert.throws(() => kit.session.respond('appr-7', { optionId: 'cancel' }), /不是处理审批的方式/);
    assert.throws(() => kit.session.respond('appr-7', { optionId: 'nope' }), /不是处理审批的方式/);
    assert.deepEqual(kit.replies(), [], '答错了什么都不送出去');
    kit.session.respond('appr-7', { optionId: 'acceptForSession' });
    assert.deepEqual(kit.replies(), [{ id: 101, result: { decision: 'acceptForSession' } }]);
    assert.throws(() => kit.session.respond('appr-7', { optionId: 'accept' }), /已经不在了/);
  });

  it('FR-PRM-05 直接输入文字 = 拒绝并给出反馈：新式审批先拒绝、下一轮带上这句话；旧式审批拒绝时直接带上', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '删库');
    kit.server(201, 'item/fileChange/requestApproval', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-file-1', reason: '修改 src/a.ts' });
    kit.session.respond('item-file-1', { text: '别删数据库，改成软删除' });
    assert.deepEqual(kit.replies(), [{ id: 201, result: { decision: 'decline' } }]);
    assert.equal(kit.sent('turn/start').length, 1, '这一轮还没结束，反馈先排着');
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed', items: [] } });
    assert.deepEqual(kit.sent('turn/start')[1]?.params, { threadId: 'thr-1', input: [{ type: 'text', text: '别删数据库，改成软删除' }] });

    startTurn(kit, '再删一次', 'turn-2');
    kit.server(202, 'applyPatchApproval', { conversationId: 'thr-1', callId: 'patch-9', fileChanges: { 'db.sql': { type: 'delete', content: '' } } });
    kit.session.respond('patch-9', { text: '别动这个文件' });
    assert.deepEqual(kit.replies().at(-1), { id: 202, result: { decision: { denied: { rejection: '别动这个文件' } } } });
  });

  it('FR-PRM-04 子智能体：它的审批带着名字出现在父线程；它自己线程上的输出不混进来；额度用完如实报并带重置时间', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '叫个人来审', 'turn-3');
    const lines = fixture('scripted-subagent-limit.ndjson');
    // 前四行是子智能体线程自己的活动：它在跑、它说话、它那一轮结束。
    for (const line of lines.slice(0, 4)) kit.session.handleLine(JSON.stringify(line));
    assert.deepEqual(ofType(kit.events, 'background.started'), [{ type: 'background.started', taskId: 'thr-sub-1', name: 'reviewer', nativeAgent: true }]);
    assert.deepEqual(ofType(kit.events, 'text.delta'), [], '子智能体线程上的话不混进父线程');
    assert.deepEqual(turnEnded(kit.events), [], '子智能体那一轮结束不算父线程的这一轮结束');
    // 后面是它的审批、它结束、额度用完、父线程这一轮失败。
    for (const line of lines.slice(4)) kit.session.handleLine(JSON.stringify(line));

    assert.deepEqual(ofType(kit.events, 'background.ended'), [{ type: 'background.ended', taskId: 'thr-sub-1' }]);

    const asked = ofType(kit.events, 'permission.request');
    assert.equal(asked.length, 1);
    assert.deepEqual(
      { agentName: asked[0]?.agentName, summary: asked[0]?.summary, command: asked[0]?.detail?.command },
      { agentName: 'reviewer', summary: 'reviewer：运行命令', command: ['git push'] },
    );

    // 这一轮没结束时来的错误不单独报（回合结束的通知会带着同一条错误）；额度受限报一次
    assert.deepEqual(ofType(kit.events, 'rateLimited'), [{ type: 'rateLimited', resetAt: 1_900_000_000_000 }]);
    const ended = turnEnded(kit.events);
    assert.equal(ended.length, 1);
    assert.equal(ended[0]?.reason, 'error');
    assert.match(ended[0]?.message ?? '', /usage limit.*重置时间见额度页/);
    assert.deepEqual(ofType(kit.events, 'error'), []);
  });

  it('FR-PRV-07 codex 自己会重试的错误不打扰人；是额度或限流就只报一次', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 62, resetsAt: 1900000000 } } });
    kit.notify('error', { threadId: 'thr-1', turnId: 'turn-1', error: { message: 'connection reset', codexErrorInfo: 'responseStreamDisconnected' }, willRetry: true });
    kit.notify('error', { threadId: 'thr-1', turnId: 'turn-1', error: { message: 'slow down', codexErrorInfo: 'rateLimitExceeded' }, willRetry: true });
    kit.notify('error', { threadId: 'thr-1', turnId: 'turn-1', error: { message: 'again', codexErrorInfo: 'rateLimitExceeded' }, willRetry: true });
    assert.deepEqual(ofType(kit.events, 'rateLimited'), [{ type: 'rateLimited', resetAt: null }], '窗口没用满时不知道重置时间，不猜');
    assert.deepEqual(ofType(kit.events, 'error'), []);
    assert.deepEqual(turnEnded(kit.events), []);
  });

  it('回合之外来的错误如实报给人', () => {
    const kit = make();
    ready(kit);
    kit.notify('error', { threadId: 'thr-1', turnId: 'turn-404', error: { message: 'thread closed' }, willRetry: false });
    assert.deepEqual(ofType(kit.events, 'error'), [{ type: 'error', message: 'thread closed' }]);
  });

  it('FR-INB-11 提问：一题一卡；一次问两题就答完一题再问下一题；答复按 codex 要的形状送回', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '问我');
    kit.server(103, 'item/tool/requestUserInput', {
      threadId: 'thr-1',
      turnId: 'turn-1',
      itemId: 'item-ask-1',
      isBlocking: true,
      questions: [
        { id: 'manager', header: '包管理器', question: '用哪个包管理器？', options: [{ label: 'npm', description: '最常见' }, { label: 'pnpm' }] },
        { id: 'note', header: '备注', question: '还有什么要交代的？' },
      ],
    });
    const questions = ofType(kit.events, 'question');
    assert.deepEqual(questions, [
      {
        type: 'question',
        requestId: 'item-ask-1',
        text: '用哪个包管理器？',
        options: [
          { id: 'npm', label: 'npm：最常见' },
          { id: 'pnpm', label: 'pnpm' },
        ],
      },
    ]);

    assert.throws(() => kit.session.respond('item-ask-1', { optionId: 'yarn' }), /不在问题里/);
    kit.session.respond('item-ask-1', { optionId: 'npm' });
    assert.deepEqual(kit.replies(), [], '还有一题没答，先不送');
    assert.deepEqual(ofType(kit.events, 'question').at(-1), { type: 'question', requestId: 'item-ask-1#2', text: '还有什么要交代的？', options: null });

    assert.throws(() => kit.session.respond('item-ask-1#2', { optionId: 'npm' }), /直接写一句/);
    kit.session.respond('item-ask-1#2', { text: '就这样' });
    assert.deepEqual(kit.replies(), [{ id: 103, result: { answers: { manager: { answers: ['npm'] }, note: { answers: ['就这样'] } } } }]);
  });

  it('MCP 的表单请求：接得住的变成提问卡；接不住的与要凭据的如实拒绝，不伪造应答', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.server(104, 'mcpServer/elicitation/request', {
      serverName: 'docs',
      threadId: 'thr-1',
      turnId: 'turn-1',
      mode: 'form',
      message: '要查哪个文档站？',
      requestedSchema: { type: 'object', properties: { site: { type: 'string' } }, required: ['site'] },
    });
    assert.deepEqual(ofType(kit.events, 'question'), [{ type: 'question', requestId: '104', text: '要查哪个文档站？', options: null }]);
    kit.session.respond('104', { text: 'docs.example' });
    assert.deepEqual(kit.replies(), [{ id: 104, result: { action: 'accept', content: { site: 'docs.example' } } }]);

    kit.server(105, 'mcpServer/elicitation/request', { serverName: 'docs', threadId: 'thr-1', mode: 'url', elicitationId: 'el-1', message: '去网页里授权', url: 'https://example.com' });
    kit.server(106, 'account/chatgptAuthTokens/refresh', { conversationId: 'thr-1' });
    assert.deepEqual(kit.replies().slice(1), [
      { id: 105, error: { code: -32601, message: 'Ruddan 不支持这个请求' } },
      { id: 106, error: { code: -32601, message: 'Ruddan 不支持这个请求' } },
    ]);
    const errors = ofType(kit.events, 'error').map((event) => event.message);
    assert.equal(errors.length, 2);
    assert.match(errors[0] ?? '', /不打开网页/);
    assert.match(errors[1] ?? '', /不读取、不转发任何凭据/);
  });

  it('FR-PRV-06 中断：这一轮的标识还没到就先记着，到了再发；回合以中断收尾', () => {
    const kit = make();
    ready(kit);
    kit.session.write('慢');
    kit.session.interrupt();
    assert.equal(kit.sent('turn/interrupt').length, 0, '还不知道这一轮的标识，先不发');
    const turn = kit.sent('turn/start')[0];
    assert.ok(turn !== undefined);
    kit.reply(turn.id, { turn: { id: 'turn-9', status: 'inProgress', items: [] } });
    const interrupts = kit.sent('turn/interrupt');
    assert.equal(interrupts.length, 1, '标识到了就把中断发出去，只发一次');
    assert.equal(typeof interrupts[0]?.id, 'number');
    assert.deepEqual(interrupts[0]?.params, { threadId: 'thr-1', turnId: 'turn-9' });
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-9', status: 'interrupted', items: [] } });
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', providerTurnId: 'turn-9', reason: 'interrupted' }]);
    assert.equal(kit.session.alive, true);
  });

  it('FR-PRV-06 codex 自己了结了一条请求：告诉 Ruddan 撤回待办，之后人再来答不会送出去', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.server(301, 'item/commandExecution/requestApproval', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-1', command: 'make' });
    kit.notify('serverRequest/resolved', { requestId: 301, threadId: 'thr-1' });
    assert.deepEqual(ofType(kit.events, 'request.cancelled'), [{ type: 'request.cancelled', requestId: 'item-1' }]);
    assert.throws(() => kit.session.respond('item-1', { optionId: 'accept' }), /已经不在了/);
    assert.deepEqual(kit.replies(), []);

    // 不是我们这条线程上挂着的请求：不动。
    kit.notify('serverRequest/resolved', { requestId: 999, threadId: 'thr-sub' });
    assert.deepEqual(ofType(kit.events, 'request.cancelled'), [{ type: 'request.cancelled', requestId: 'item-1' }], '同一条不重复报，别人的不报');
  });

  it('FR-PRV-06 回合被中断时挂着的审批：codex 随后了结它，待办才撤回；回合结束本身不撤', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.server(302, 'item/commandExecution/requestApproval', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-2', approvalId: 'appr-2', command: 'rm -rf build' });
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } });
    assert.deepEqual(kit.events.at(-1), { type: 'turn.ended', providerTurnId: 'turn-1', reason: 'interrupted' });
    assert.deepEqual(ofType(kit.events, 'request.cancelled'), [], 'codex 还没说这条请求作废，先不替它说');
    assert.throws(() => kit.session.respond('appr-2', { optionId: 'accept' }), /已经不在了/);

    kit.notify('serverRequest/resolved', { requestId: 302, threadId: 'thr-1' });
    assert.deepEqual(ofType(kit.events, 'request.cancelled'), [{ type: 'request.cancelled', requestId: 'appr-2' }], '通知到了，按交给 Ruddan 的标识撤回');
    assert.deepEqual(kit.replies(), [], '撤回不是答复，什么都不送给 codex');

    // 进程退出后 Ruddan 自己会收掉待办：之后再来同样的通知也不再报。
    kit.session.finish({ exitCode: 0, signal: null });
    const before = ofType(kit.events, 'request.cancelled').length;
    kit.session.handleLine(JSON.stringify({ method: 'serverRequest/resolved', params: { requestId: 302, threadId: 'thr-1' } }));
    assert.equal(ofType(kit.events, 'request.cancelled').length, before);
  });

  it('FR-PRV-06 一次问了多题：codex 了结请求时，只撤还挂着的那一张卡', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, '问我');
    kit.server(303, 'item/tool/requestUserInput', {
      threadId: 'thr-1',
      turnId: 'turn-1',
      itemId: 'item-ask-9',
      isBlocking: true,
      questions: [
        { id: 'a', header: '甲', question: '第一题？', options: [{ label: '是' }, { label: '否' }] },
        { id: 'b', header: '乙', question: '第二题？', options: [{ label: '是' }, { label: '否' }] },
      ],
    });
    kit.session.respond('item-ask-9', { optionId: '是' });
    kit.notify('serverRequest/resolved', { requestId: 303, threadId: 'thr-1' });
    assert.deepEqual(ofType(kit.events, 'request.cancelled'), [{ type: 'request.cancelled', requestId: 'item-ask-9#2' }], '第一张卡人已经答过，不撤');
    assert.deepEqual(kit.replies(), [], '没答完的请求不送半份答复');
  });

  it('FR-PRV-02 续接：带着上一次的线程标识；续接失败如实说一声，再新建', () => {
    const kit = make({ resumeSessionId: 'thr-old' });
    kit.session.start();
    const init = kit.sent('initialize')[0];
    assert.ok(init !== undefined);
    kit.reply(init.id, { userAgent: 'fake-codex/0.0.1', platformFamily: 'unix', platformOs: 'macos', codexHome: '/tmp/codex' });
    const resume = kit.sent('thread/resume')[0];
    assert.ok(resume !== undefined, '有上一次的标识就先续接');
    assert.deepEqual(resume.params, { threadId: 'thr-old', cwd: '/tmp/proj', approvalPolicy: 'untrusted', sandbox: 'workspace-write', excludeTurns: true });
    kit.fail(resume.id, -32600, 'thread not found: thr-old');
    // 改用新线程不是出错，是一句提示：线程不该因此显示成失败。
    assert.deepEqual(ofType(kit.events, 'error'), []);
    const notice = ofType(kit.events, 'notice')[0];
    assert.match(notice?.message ?? '', /thread\/resume.*改为新线程/);
    const start = kit.sent('thread/start')[0];
    assert.ok(start !== undefined);
    kit.reply(start.id, { thread: { id: 'thr-new' } });
    assert.deepEqual(ofType(kit.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'thr-new' }]);
    assert.deepEqual(kit.givenUp, []);

    const fine = make({ resumeSessionId: 'thr-old' });
    fine.session.start();
    fine.reply(fine.sent('initialize')[0]?.id, { userAgent: 'x' });
    fine.reply(fine.sent('thread/resume')[0]?.id, { thread: { id: 'thr-old' } });
    assert.deepEqual(ofType(fine.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'thr-old' }]);
  });

  it('FR-PRV-02 握手失败、建线程失败：如实报错，并让驱动结束进程', () => {
    const kit = make();
    kit.session.start();
    kit.fail(kit.sent('initialize')[0]?.id, -32601, 'Unhandled request: initialize');
    assert.deepEqual(kit.givenUp, ['codex 拒绝了 initialize：Unhandled request: initialize（错误码 -32601）']);
    assert.deepEqual(kit.sent('initialized'), [], '握手没成就不该往下走');

    const other = make();
    readyUntilThreadStart(other);
    other.fail(other.sent('thread/start')[0]?.id, -32000, 'no auth');
    assert.match(other.givenUp[0] ?? '', /thread\/start/);
  });

  it('FR-PRV-06 进程在回合中间退出：这一轮如实收尾，未决的请求作废；排着没发的消息也如实交代', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.session.write('排在后面的');
    kit.server(401, 'item/commandExecution/requestApproval', { threadId: 'thr-1', turnId: 'turn-1', itemId: 'item-1', command: 'make' });
    kit.session.finish({ exitCode: 1, signal: null, error: 'codex 进程退出了（退出码 1）：quota' });
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', reason: 'error', message: 'codex 进程退出了（退出码 1）：quota' }]);
    assert.deepEqual(kit.events.at(-1), { type: 'exited', exitCode: 1, signal: null });
    assert.equal(kit.session.alive, false);
    assert.throws(() => kit.session.write('y'), /已经结束/);
    assert.throws(() => kit.session.respond('item-1', { optionId: 'accept' }), /已经结束/);

    // 握手还没完成时收下的消息一直排着；进程没了就如实说没送到，也说清是没握上手。
    const pending = make();
    pending.session.write('还没发出去的');
    pending.session.finish({ exitCode: 0, signal: null });
    assert.deepEqual(turnEnded(pending.events), [
      { type: 'turn.ended', reason: 'error', message: 'codex 在完成握手、建好线程之前就退出了；排队的 1 条消息没有送达' },
    ]);
  });

  it('中断之后进程退出算中断，不算出错；协议之外的行少量跳过，连续太多就放弃', () => {
    const kit = make();
    ready(kit);
    startTurn(kit, 'x');
    kit.session.interrupt();
    kit.session.finish({ exitCode: -1, signal: 15 });
    assert.deepEqual(turnEnded(kit.events), [{ type: 'turn.ended', reason: 'interrupted' }]);

    const noisy = make();
    ready(noisy);
    for (let index = 0; index < 100; index += 1) noisy.session.handleLine('some warning from a wrapper');
    assert.deepEqual(noisy.givenUp, []);
    noisy.session.handleLine('another warning from a wrapper');
    assert.equal(noisy.givenUp.length, 1);
    assert.match(noisy.givenUp[0] ?? '', /连续 100 行不是协议消息/);
  });
});

/** 走到“握手完成、thread/start 已发出”。 */
function readyUntilThreadStart(kit: Kit): void {
  kit.session.start();
  kit.reply(kit.sent('initialize')[0]?.id, { userAgent: 'fake-codex/0.0.1' });
}

it('FR-THR-01 新建与续接都传递用户指定的模型', () => {
  for (const options of [{ model: 'example-model' }, { resumeSessionId: 'prior', model: 'example-model' }]) {
    const kit = make(options);
    ready(kit);
    const request = kit.sent(options.resumeSessionId ? 'thread/resume' : 'thread/start')[0];
    assert.equal((request?.params as { model: string }).model, options.model);
  }
});

it('FR-THR-05 握手之前收到的图片和指定模型一起传给 turn/start', () => {
  const kit = make();
  kit.session.write('看图', [{ mediaType: 'image/png', data: 'YWJj' }], 'test-model');
  ready(kit);
  assert.deepEqual(kit.sent('turn/start')[0]?.params, {
    threadId: 'thr-1', model: 'test-model',
    input: [{ type: 'text', text: '看图' }, { type: 'image', url: 'data:image/png;base64,YWJj' }],
  });
});

it('FR-THR-05 只带图片、没有文字的消息照发；既没有文字也没有图片的才不产生回合；模型只管它所在的那一轮', () => {
  const kit = make();
  ready(kit);
  kit.session.write('', [{ mediaType: 'image/jpeg', data: '/9j/' }]);
  assert.deepEqual(kit.sent('turn/start')[0]?.params, {
    threadId: 'thr-1',
    input: [{ type: 'image', url: 'data:image/jpeg;base64,/9j/' }],
  });
  kit.session.write('   ');
  assert.equal(kit.sent('turn/start').length, 1, '什么都没有的消息不产生回合');

  const finishTurn = (turnId: string): void => {
    kit.reply(kit.sent('turn/start').at(-1)?.id, { turn: { id: turnId, status: 'inProgress', items: [] } });
    kit.notify('turn/completed', { threadId: 'thr-1', turn: { id: turnId, status: 'completed', items: [] } });
  };
  finishTurn('turn-1');
  kit.session.write('这一轮换个模型', [], 'only-this-turn');
  assert.equal((kit.sent('turn/start')[1]?.params as { model?: string }).model, 'only-this-turn');
  finishTurn('turn-2');
  kit.session.write('下一轮不带了');
  assert.equal(Object.hasOwn(kit.sent('turn/start')[2]?.params ?? {}, 'model'), false, '没指定模型的那一轮不带 model，用线程自己的');
});
it('FR-PRV-08 推理强度只进入 turn/start，能与模型一起送达', () => {
  const kit = make();
  ready(kit);
  void kit.session.writeWithReceipt('检查变更', [], 'model-demo', 'high');
  assert.deepEqual(kit.sent('turn/start')[0]?.params, {
    threadId: 'thr-1', model: 'model-demo', effort: 'high', input: [{ type: 'text', text: '检查变更' }],
  });
});
