import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import type { PermissionMode } from '@marina/contracts';
import type { ProviderEvent } from '@marina/provider-core';
import { CODEX_CAPABILITIES, buildCodexCommand, codexAdapter, createCodexAdapter, policyFor, startCodexProcess } from './driver.ts';
import type { CodexSession } from './session.ts';

const PEER = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'fake-codex-app-server.mjs');

interface PeerLogEntry {
  got?: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
  broken?: string;
}

interface StartOptions {
  resumeSessionId?: string;
  mode?: PermissionMode;
  peerEnv?: Record<string, string>;
  command?: string[];
  permissionModeFor?: () => PermissionMode | null;
}

interface Harness {
  session: CodexSession;
  events: ProviderEvent[];
  dir: string;
  read: () => PeerLogEntry[];
}

/** 起一个真的子进程（假的 codex app-server），收集驱动发出的事件与对端收到的东西。 */
function start(t: TestContext, options: StartOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'marina-provider-codex-'));
  const logFile = join(dir, 'peer.log');
  const events: ProviderEvent[] = [];
  const session = startCodexProcess(
    {
      threadId: 't1',
      command: options.command ?? [process.execPath, PEER, 'app-server'],
      cwd: dir,
      env: { FAKE_CODEX_LOG: logFile, ...(options.peerEnv ?? {}) },
      resumeSessionId: options.resumeSessionId ?? null,
      mode: options.mode,
    },
    (event) => events.push(event),
    { permissionModeFor: options.permissionModeFor },
  );
  t.after(() => {
    try {
      session.kill();
    } catch {
      // 已经结束的会话没什么可收尾的。
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    session,
    events,
    dir,
    read: () => {
      try {
        return readFileSync(logFile, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as PeerLogEntry);
      } catch {
        return [];
      }
    },
  };
}

function ofType<T extends ProviderEvent['type']>(events: ProviderEvent[], type: T): Extract<ProviderEvent, { type: T }>[] {
  return events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);
}

const texts = (events: ProviderEvent[]): string[] => ofType(events, 'text.delta').map((event) => event.text);

async function waitFor(events: ProviderEvent[], predicate: (event: ProviderEvent) => boolean, what: string): Promise<ProviderEvent> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等不到：${what}；已收到：${JSON.stringify(events)}`);
}

const ready = (event: ProviderEvent): boolean => event.type === 'session.ready';
const turnEnded = (event: ProviderEvent): boolean => event.type === 'turn.ended';
const exited = (event: ProviderEvent): boolean => event.type === 'exited';

/** 对端收到的应答（带 id、不带 method 的那些）。 */
function repliesReceivedByPeer(h: Harness): unknown[] {
  return h.read()
    .map((entry) => entry.got)
    .filter((message): message is NonNullable<PeerLogEntry['got']> => message !== undefined && message.method === undefined && message.result !== undefined);
}

/** 等对端把某条方法记进日志。 */
async function waitPeer(h: Harness, predicate: (entry: PeerLogEntry) => boolean, what: string): Promise<PeerLogEntry> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = h.read().find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`对端没收到：${what}；已收到：${JSON.stringify(h.read())}`);
}

describe('Codex 驱动：起真实的子进程跑通整条链路（FR-PRV-02、13）', () => {
  it('FR-PRV-13 能力声明如实：只声明对得上的三档模式；“自动接受编辑”在 codex 里没有对应的组合，不声明', () => {
    assert.deepEqual(CODEX_CAPABILITIES.permissionModes, ['supervised', 'auto', 'fullAccess']);
    assert.equal(CODEX_CAPABILITIES.output, 'structured');
    assert.equal(CODEX_CAPABILITIES.structuredRequests, true);
    assert.equal(CODEX_CAPABILITIES.detectsTurnEnds, true);
    assert.equal(CODEX_CAPABILITIES.supportsResume, true);
    assert.equal(CODEX_CAPABILITIES.supportsQueue, true);
    assert.equal(CODEX_CAPABILITIES.supportsSteer, false, '协议里有 turn/steer，但驱动还没实现，不声明');
    assert.equal(CODEX_CAPABILITIES.supportsFork, false);
    assert.equal(CODEX_CAPABILITIES.supportsImageInput, true, '可用图片输入');
    assert.equal(createCodexAdapter().id, 'codex');
    assert.equal(codexAdapter.id, 'codex');
  });

  it('FR-PRM-02、FR-PRM-06 线程的模式对应 codex 的策略：没给就是监督；对不上的档回落到监督', () => {
    assert.deepEqual(policyFor(null), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    assert.deepEqual(policyFor(undefined), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    assert.deepEqual(policyFor('supervised'), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' });
    assert.deepEqual(policyFor('auto'), { approvalPolicy: 'on-request', sandbox: 'workspace-write' });
    assert.deepEqual(policyFor('autoAcceptEdits'), { approvalPolicy: 'untrusted', sandbox: 'workspace-write' }, '对不上就按最严的来');
    // 线程显式选了完全访问才用得上这一行；默认监督，不预填。
    assert.deepEqual(policyFor('fullAccess'), { approvalPolicy: 'never', sandbox: 'danger-full-access' });
  });

  it('平台红线：命令必须是 codex app-server；不许写跳过审批的参数，也不许另写一份策略；其余配置原样带上', () => {
    assert.throws(() => buildCodexCommand(['/usr/local/bin/codex']), /codex app-server/, '驱动不替用户补子命令');
    assert.deepEqual(buildCodexCommand(['/usr/local/bin/codex', 'app-server']), ['/usr/local/bin/codex', 'app-server']);
    assert.deepEqual(buildCodexCommand(['/usr/local/bin/codex', 'app-server', '-c', 'model="gpt-x"', '--profile', 'work', '--config=reasoning_effort="high"']), [
      '/usr/local/bin/codex',
      'app-server',
      '-c',
      'model="gpt-x"',
      '--profile',
      'work',
      '--config=reasoning_effort="high"',
    ]);
    // security-allow(skip-permissions): 下面每一行都是在断言“这个参数会被拒绝”
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--dangerously-bypass-approvals-and-sandbox']), /会跳过审批/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--full-auto']), /会跳过审批/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--yolo']), /会跳过审批/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--ask-for-approval', 'never']), /由驱动按线程的模式负责/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '-a', 'never']), /由驱动按线程的模式负责/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--sandbox', 'danger-full-access']), /由驱动按线程的模式负责/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '-c', 'approval_policy="never"']), /approval_policy/);
    assert.throws(() => buildCodexCommand(['/codex', 'app-server', '--config=sandbox_mode="danger-full-access"']), /sandbox_mode/);
    assert.throws(() => buildCodexCommand(['/codex', 'exec', 'do something']), /app-server/);
    assert.throws(() => buildCodexCommand([]), /command is empty/);
  });

  it('FR-PRV-02 对话：握手两步、建线程（按监督）、开始一轮、收到文本与用量，回合结束；进程留着可以接着聊', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    assert.deepEqual(ofType(h.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'fake-thread-1' }]);
    assert.equal(ofType(h.events, 'started').length, 1);

    h.session.write('hello');
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'completed' }]);
    assert.deepEqual(texts(h.events), ['你好！']);
    assert.deepEqual(ofType(h.events, 'usage'), [{ type: 'usage', model: 'fake-model', inputTokens: 40, outputTokens: 10, cachedTokens: 30, contextUsedPct: 0 }]);
    assert.equal(h.session.alive, true, '回合结束后进程还在');

    const methods = h.read()
      .map((entry) => entry.got?.method)
      .filter((method): method is string => typeof method === 'string');
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/start', 'turn/start']);
    const threadStart = await waitPeer(h, (entry) => entry.got?.method === 'thread/start', 'thread/start');
    assert.deepEqual(threadStart.got?.params, { cwd: h.dir, approvalPolicy: 'untrusted', sandbox: 'workspace-write' }, '没指定模式时按监督启动');
    const initialize = h.read().find((entry) => entry.got?.method === 'initialize')?.got?.params;
    assert.equal(typeof initialize, 'object');

    h.session.write('再来一轮');
    await waitFor(h.events, (event) => event.type === 'turn.ended' && h.events.filter(turnEnded).length === 2, '第二轮结束');
    assert.equal(h.read().filter((entry) => entry.got?.method === 'turn/start').length, 2);
  });

  it('FR-PRM-03 审批往返：命令与选项含义到上层，答复原样送回 codex，它接着把这一轮走完', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('需要许可');
    const asked = await waitFor(h.events, (event) => event.type === 'permission.request', '审批请求');
    assert.equal(asked.type, 'permission.request');
    if (asked.type === 'permission.request') {
      assert.deepEqual(
        { requestId: asked.requestId, kind: asked.kind, command: asked.detail?.command, outcomes: asked.optionOutcomes, options: asked.options.map((option) => option.id) },
        { requestId: 'item-cmd-1', kind: 'command', command: ['npm test'], outcomes: { accept: 'allow', acceptForSession: 'allow', decline: 'deny' }, options: ['accept', 'acceptForSession', 'decline'] },
      );
    }

    h.session.respond('item-cmd-1', { optionId: 'accept' });
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'completed' }]);
    assert.deepEqual(texts(h.events), ['好的，测试跑完了。']);
    assert.deepEqual(ofType(h.events, 'tool.result').map((event) => (event.type === 'tool.result' ? event.ok : null)), [true]);
    assert.deepEqual(repliesReceivedByPeer(h), [{ id: 100, result: { decision: 'accept' } }]);
  });

  it('FR-INB-11 提问往返：问题变成提问卡，答复按 codex 要的形状送回', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('需要提问');
    const asked = await waitFor(h.events, (event) => event.type === 'question', '提问');
    assert.equal(asked.type, 'question');
    if (asked.type === 'question') {
      assert.deepEqual(
        { requestId: asked.requestId, text: asked.text, options: asked.options },
        { requestId: 'item-ask-1', text: '用哪个包管理器？', options: [{ id: 'npm', label: 'npm' }, { id: 'pnpm', label: 'pnpm' }] },
      );
    }
    h.session.respond('item-ask-1', { optionId: 'pnpm' });
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(texts(h.events), ['选的是 pnpm。']);
    assert.deepEqual(repliesReceivedByPeer(h), [{ id: 100, result: { answers: { manager: { answers: ['pnpm'] } } } }]);
  });

  it('FR-PRV-06 中断：发 turn/interrupt，回合以中断收尾；kill 之后进程退出', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('慢一点');
    await waitFor(h.events, (event) => event.type === 'text.delta', '回合开始');
    h.session.interrupt();
    await waitFor(h.events, turnEnded, '中断收尾');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'interrupted' }]);
    await waitPeer(h, (entry) => entry.got?.method === 'turn/interrupt', 'turn/interrupt');

    h.session.kill();
    await waitFor(h.events, exited, '进程退出');
    assert.equal(h.session.alive, false);
    assert.equal(ofType(h.events, 'turn.ended').length, 1, '空闲时结束会话不多报一个回合');
  });

  it('FR-PRV-07 额度用完：如实报“额度受限”并带上重置时间，这一轮按出错收尾', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('这次会失败');
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'rateLimited'), [{ type: 'rateLimited', resetAt: 1_900_000_000_000 }]);
    const ended = ofType(h.events, 'turn.ended')[0];
    assert.equal(ended?.reason, 'error');
    assert.match(ended?.type === 'turn.ended' ? (ended.message ?? '') : '', /usage limit/);
  });

  it('FR-PRV-02 续接：带着上一次的线程标识；续接不上就如实说一声，再新建', async (t) => {
    const fine = start(t, { resumeSessionId: 'thr-old' });
    await waitFor(fine.events, ready, '线程就绪');
    assert.deepEqual(ofType(fine.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'thr-old' }]);
    const resume = await waitPeer(fine, (entry) => entry.got?.method === 'thread/resume', 'thread/resume');
    assert.equal(resume.got?.params?.threadId, 'thr-old');

    const lost = start(t, { resumeSessionId: 'thr-gone', peerEnv: { FAKE_CODEX_LOSE_THREADS: '1' } });
    await waitFor(lost.events, ready, '线程就绪');
    assert.deepEqual(ofType(lost.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'fake-thread-1' }]);
    // 续接不上、改用新线程是一句提示，不是错误。
    assert.deepEqual(ofType(lost.events, 'error'), []);
    const notice = ofType(lost.events, 'notice')[0];
    assert.match(notice?.message ?? '', /thread\/resume.*改为新线程/);
  });

  it('FR-THR-05 图片与这一轮的模型经真实进程送到 codex：图片是数据地址，模型只管它所在的那一轮', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('看图', [{ mediaType: 'image/png', data: 'YWJj' }], 'fake-model');
    const first = await waitPeer(h, (entry) => entry.got?.method === 'turn/start', 'turn/start');
    assert.equal(first.got?.params?.model, 'fake-model');
    assert.deepEqual(first.got?.params?.input, [{ type: 'text', text: '看图' }, { type: 'image', url: 'data:image/png;base64,YWJj' }]);
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(texts(h.events), ['你好！'], '假的 app-server 不认图片，照常回话');

    h.session.write('下一轮不指定模型');
    const promptOf = (entry: PeerLogEntry): unknown => (entry.got?.params?.input as { text?: string }[] | undefined)?.[0]?.text;
    const second = await waitPeer(h, (entry) => entry.got?.method === 'turn/start' && promptOf(entry) === '下一轮不指定模型', '第二轮的 turn/start');
    assert.equal(Object.hasOwn(second.got?.params ?? {}, 'model'), false, '没指定模型的那一轮不带 model');
  });

  it('FR-PRV-06 等人批准的那一轮被中断：回合以中断收尾，挂着的审批随后撤回；不替人答复', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '线程就绪');
    h.session.write('许可');
    await waitFor(h.events, (event) => event.type === 'permission.request', '审批请求');
    h.session.interrupt();
    await waitFor(h.events, turnEnded, '中断收尾');
    await waitFor(h.events, (event) => event.type === 'request.cancelled', '请求撤回');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', providerTurnId: 'turn-1', reason: 'interrupted' }]);
    const order = h.events.map((event) => event.type);
    const asked = order.indexOf('permission.request');
    const withdrawn = order.indexOf('request.cancelled');
    assert.ok(asked >= 0 && withdrawn > asked, '撤回的是刚才那条审批');
    assert.equal(order.filter((type) => type === 'request.cancelled').length, 1, '只撤一次');
    assert.deepEqual(repliesReceivedByPeer(h), [], '撤回不是答复，什么都不送给 codex');
  });

  it('FR-PRM-02 完全访问只在线程显式选了它的时候才用；默认不会带上跳过审批的策略', async (t) => {
    // security-allow(mode-candidate): 这条测试验证的是“只有线程显式选了完全访问才会带上跳过审批的策略”；默认是监督，上面几条断言盯着的正是这一点
    const explicit = start(t, { mode: 'fullAccess' });
    await waitFor(explicit.events, ready, '线程就绪');
    const threadStart = await waitPeer(explicit, (entry) => entry.got?.method === 'thread/start', 'thread/start');
    assert.deepEqual(
      { approvalPolicy: threadStart.got?.params?.approvalPolicy, sandbox: threadStart.got?.params?.sandbox },
      { approvalPolicy: 'never', sandbox: 'danger-full-access' },
    );

    // 契约 v1 之前的接法：由接线选项告诉驱动线程的模式。
    const injected = start(t, { permissionModeFor: () => 'auto' });
    await waitFor(injected.events, ready, '线程就绪');
    const injectedStart = await waitPeer(injected, (entry) => entry.got?.method === 'thread/start', 'thread/start');
    assert.equal(injectedStart.got?.params?.approvalPolicy, 'on-request');
  });

  it('FR-PRV-02 起不来的两种情况如实报：程序不是 app-server、找不到程序', async (t) => {
    const notServer = start(t, {
      command: [process.execPath, '-e', "process.stdout.write('codex 1.0.0\\nusage: codex <command>\\n'); setTimeout(() => process.exit(0), 400);", 'app-server'],
      peerEnv: { FAKE_CODEX_LOG: '' },
    });
    notServer.session.write('hello');
    await waitFor(notServer.events, turnEnded, '起不来的说明');
    const ended = ofType(notServer.events, 'turn.ended')[0];
    assert.equal(ended?.reason, 'error');
    assert.match(ended?.type === 'turn.ended' ? (ended.message ?? '') : '', /完成握手、建好线程之前就退出了.*没有送达/);
    await waitFor(notServer.events, exited, '进程退出');

    const missing = start(t, { command: ['/nonexistent/path/to/codex', 'app-server'] });
    await waitFor(missing.events, exited, '进程退出');
    assert.deepEqual(ofType(missing.events, 'exited'), [{ type: 'exited', exitCode: -1, signal: null }]);
  });
});
