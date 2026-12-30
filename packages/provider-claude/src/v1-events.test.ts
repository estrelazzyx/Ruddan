import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import type { PermissionMode } from '@marina/contracts';
import type { ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { CLAUDE_CAPABILITIES, claudeAdapter, createClaudeAdapter, startClaudeProcess } from './driver.ts';
import { parseFrame, permissionMeta, type InboundFrame } from './protocol.ts';
import { ClaudeSession } from './session.ts';

// 契约 v1 给 provider-core 加了 session.ready、tool.result、background.* 这些事件，也加了 StartSessionInput 上的
// mode 与 resumeSessionId。这个文件专测驱动对它们的对齐；基础的对话、审批、停止、恢复在 driver.test.ts 与 protocol.test.ts。

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');
const PEER = join(FIXTURES, 'fake-claude.mjs');

/** 读一份真实录制（Claude Code 2.1.322），每行一帧，顺序固定。 */
function load(name: string): InboundFrame[] {
  return readFileSync(join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const frame = parseFrame(line);
      if (frame === null) throw new Error(`${name} 里有不是 JSON 的行`);
      return frame;
    });
}

const recordedTasks = load('recorded-tasks-2.1.322.ndjson');
const recordedAssistant = load('recorded-2.1.322.ndjson');

function ofType<T extends ProviderEvent['type']>(events: ProviderEvent[], type: T): Extract<ProviderEvent, { type: T }>[] {
  return events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);
}

function pure() {
  const events: ProviderEvent[] = [];
  const sent: string[] = [];
  const session = new ClaudeSession({
    emit: (event) => events.push(event),
    sink: {
      write: (line) => sent.push(line),
    },
  });
  return { session, events, sent };
}

/** 起一个真的子进程（假 claude）。驱动把协议参数紧跟在程序后面，所以对端经一个壳脚本转到 node。 */
function startPeer(t: TestContext, input: Pick<StartSessionInput, 'mode' | 'resumeSessionId'> = {}): Peer {
  const dir = mkdtempSync(join(tmpdir(), 'marina-provider-claude-v1-'));
  const logFile = join(dir, 'peer.log');
  const peer = join(dir, 'fake-claude');
  writeFileSync(peer, `#!/bin/sh\nexec "${process.execPath}" "${PEER}" "$@"\n`, { mode: 0o755 });
  const events: ProviderEvent[] = [];
  const session = startClaudeProcess(
    { threadId: 't1', command: [peer], cwd: dir, env: { FAKE_CLAUDE_LOG: logFile }, ...input },
    (event) => events.push(event),
  );
  t.after(() => {
    try {
      session.kill();
    } catch {
      // 已经结束的会话没什么可收尾的。
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const firstEntry = (): { argv?: string[]; pid?: number } | null => {
    if (!existsSync(logFile)) return null;
    const first = readFileSync(logFile, 'utf8').split('\n')[0] ?? '';
    return first === '' ? null : (JSON.parse(first) as { argv?: string[]; pid?: number });
  };
  return {
    session,
    events,
    argv: (): string[] => firstEntry()?.argv ?? [],
    peerPid: (): number | null => firstEntry()?.pid ?? null,
  };
}

interface Peer {
  session: ClaudeSession;
  events: ProviderEvent[];
  argv: () => string[];
  /** 对端自己记下的进程号。 */
  peerPid: () => number | null;
}

async function waitFor(events: ProviderEvent[], predicate: (event: ProviderEvent) => boolean, what: string): Promise<ProviderEvent> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等不到：${what}；已收到：${JSON.stringify(events)}`);
}

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等不到：${what}`);
}

const turnEnded = (event: ProviderEvent): boolean => event.type === 'turn.ended';
const permissionAsked = (event: ProviderEvent): boolean => event.type === 'permission.request' || event.type === 'question';
const flagValue = (command: readonly string[], flag: string): string | undefined => command[command.indexOf(flag) + 1];

describe('契约 v1 对齐：后台任务', () => {
  it('FR-ORG-02 · 只按明确的任务类型识别子智能体，快照和增量的顺序不影响去重', () => {
    const h = pure();
    const feed = (frame: object) => h.session.handleLine(JSON.stringify({ type: 'system', ...frame }));
    const local = { task_id: 'sub1', task_type: 'local_agent', description: '检查返回', prompt: '不放入事件' };
    const remote = { task_id: 'sub2', task_type: 'remote_agent', subagent_type: 'reviewer' };
    const monitor = { task_id: 'bash', task_type: 'local_bash', description: 'agent' };
    feed({ subtype: 'task_started', ...local });
    feed({ subtype: 'background_tasks_changed', tasks: [local, monitor, remote] });
    feed({ subtype: 'task_started', ...remote });
    assert.deepEqual(ofType(h.events, 'background.started'), [
      { type: 'background.started', taskId: 'sub1', name: '检查返回', nativeAgent: true },
      { type: 'background.started', taskId: 'bash', name: 'agent' },
      { type: 'background.started', taskId: 'sub2', name: 'reviewer', nativeAgent: true },
    ]);
  });

  it('真实录制里同一个任务的四种说法，只报一次开始、一次结束（6.3.3）', () => {
    const h = pure();
    assert.equal(recordedTasks.length, 4);
    for (const frame of recordedTasks) h.session.handleLine(JSON.stringify(frame));
    assert.deepEqual(ofType(h.events, 'background.started'), [
      { type: 'background.started', taskId: 'b1htjkjev', name: 'Background monitor test' },
    ]);
    assert.deepEqual(ofType(h.events, 'background.ended'), [{ type: 'background.ended', taskId: 'b1htjkjev' }]);
  });

  it('FR-PRV-06 · 明确失败或停止保留原因，未知的进度更新不能提前结束任务', () => {
    const h = pure();
    const send = (subtype: string, task_id: string, payload: object = {}) =>
      h.session.handleLine(JSON.stringify({ type: 'system', subtype, task_id, ...payload }));
    for (const id of ['a', 'b', 'c']) send('task_started', id);
    send('task_updated', 'a', { patch: { status: 'waiting_for_input' } });
    assert.deepEqual(ofType(h.events, 'background.ended'), []);
    send('task_notification', 'a', { status: 'failed' });
    send('task_updated', 'b', { patch: { status: 'stopped' } });
    send('task_notification', 'b', { status: 'completed' });
    send('task_notification', 'c', { status: 'unknown' });
    assert.deepEqual(ofType(h.events, 'background.ended'), [
      { type: 'background.ended', taskId: 'a', outcome: 'failed' },
      { type: 'background.ended', taskId: 'b', outcome: 'interrupted' },
      { type: 'background.ended', taskId: 'c', outcome: 'unconfirmed' },
    ]);
  });

  it('还在跑的更新不算结束；清单里没有了才算结束；没报过开始的任务不报结束', () => {
    const h = pure();
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't2', description: '跑测试' }));
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 't2', patch: { status: 'in_progress' } }));
    assert.deepEqual(h.events, [{ type: 'background.started', taskId: 't2', name: '跑测试' }]);
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }));
    assert.deepEqual(h.events[1], { type: 'background.ended', taskId: 't2', outcome: 'unconfirmed' });
    // 开始与结束的次数要对得上，所以没报过开始的任务，它的结束通知不报。
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't9' }));
    assert.equal(h.events.length, 2);
  });

  it('会话结束后不再报后台任务的收尾', () => {
    const h = pure();
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 't2', description: '跑测试' }));
    h.session.finish({ exitCode: 0, signal: null });
    const count = h.events.length;
    h.session.handleLine(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 't2' }));
    assert.equal(h.events.length, count);
  });

  it('真实子进程：回合结束前收到三种结束的说法，也只报一次', async (t) => {
    const h = startPeer(t);
    h.session.write('background');
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'background.started'), [{ type: 'background.started', taskId: 'task-1', name: '后台监控' }]);
    assert.deepEqual(ofType(h.events, 'background.ended'), [{ type: 'background.ended', taskId: 'task-1' }]);
  });
});

describe('契约 v1 对齐：工具结果与子智能体', () => {
  it('工具结果出错时如实标成失败；内容是内容块数组时也能读出来', () => {
    const h = pure();
    h.session.handleLine(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { tool_use_id: 'toolu-1', type: 'tool_result', content: 'Command failed', is_error: true },
            { tool_use_id: 'toolu-2', type: 'tool_result', content: [{ type: 'text', text: '第一行\n第二行' }] },
          ],
        },
      }),
    );
    assert.deepEqual(ofType(h.events, 'tool.result'), [
      { type: 'tool.result', callId: 'toolu-1', ok: false, summary: 'Command failed', outputPreview: 'Command failed' },
      { type: 'tool.result', callId: 'toolu-2', ok: true, summary: '第一行', outputPreview: '第一行\n第二行' },
    ]);
  });

  it('子智能体自己的帧不冒充主线程的工具调用与结果', () => {
    const h = pure();
    const toolUse = recordedAssistant[3];
    const toolResult = recordedAssistant[4];
    const assistantText = recordedAssistant[2];
    if (toolUse === undefined || toolResult === undefined || assistantText === undefined) throw new Error('夹具不全');
    h.session.handleLine(JSON.stringify({ ...toolUse, parent_tool_use_id: 'toolu-parent' }));
    h.session.handleLine(JSON.stringify({ ...toolResult, parent_tool_use_id: 'toolu-parent' }));
    h.session.handleLine(JSON.stringify({ ...assistantText, parent_tool_use_id: null }));
    assert.deepEqual(h.events, [{ type: 'text.delta', text: 'auto mode fixture written' }], '带 parent_tool_use_id 的帧属于子智能体的内部活动');
  });

  it('真实子进程：批准后的工具结果是成功，拒绝后是失败，原因就是人给的那句话', async (t) => {
    const allowed = startPeer(t);
    allowed.session.write('use-tool');
    await waitFor(allowed.events, permissionAsked, '审批请求');
    allowed.session.respond('perm-Bash', { optionId: 'allow' });
    await waitFor(allowed.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(allowed.events, 'tool.result'), [
      { type: 'tool.result', callId: 'toolu-Bash', ok: true, summary: 'ok', outputPreview: 'ok' },
    ]);

    const denied = startPeer(t);
    denied.session.write('use-tool');
    await waitFor(denied.events, permissionAsked, '审批请求');
    denied.session.respond('perm-Bash', { text: '别跑测试，先看看' });
    await waitFor(denied.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(denied.events, 'tool.result'), [
      { type: 'tool.result', callId: 'toolu-Bash', ok: false, summary: '别跑测试，先看看', outputPreview: '别跑测试，先看看' },
    ]);
  });
});

describe('契约 v1 对齐：请求被提供方了结、出错重试的提示', () => {
  const askLine = (requestId: string, toolName: string, input: Record<string, unknown>): string =>
    JSON.stringify({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: toolName, input, tool_use_id: `toolu-${requestId}` },
    });
  /** 被打断的回合的结果帧，形状照假对端（真实录制里被打断的回合带 terminal_reason "aborted_streaming"）。 */
  const abortedResult = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: null,
    terminal_reason: 'aborted_streaming',
    errors: ['Error: Request was aborted.'],
  });
  const retryLine = (fields: Record<string, unknown>): string =>
    JSON.stringify({ type: 'system', subtype: 'api_retry', ...fields });

  it('回合被打断结束：还挂着的审批与提问逐条报“提供方已了结”，先撤回、再说回合结束；之后不能再答，也不替人答', () => {
    const h = pure();
    h.session.write('跑一下');
    h.session.handleLine(askLine('perm-Bash', 'Bash', { command: 'npm test' }));
    h.session.handleLine(
      askLine('perm-AskUserQuestion', 'AskUserQuestion', {
        questions: [{ question: '用哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
      }),
    );
    assert.deepEqual(
      h.events.map((event) => event.type),
      ['permission.request', 'question'],
    );

    h.session.handleLine(abortedResult);

    assert.deepEqual(h.events.slice(2), [
      { type: 'request.cancelled', requestId: 'perm-Bash' },
      { type: 'request.cancelled', requestId: 'perm-AskUserQuestion' },
      { type: 'turn.ended', reason: 'interrupted' },
    ]);
    // 人再去点：如实被告知这条请求已经不在了
    assert.throws(() => h.session.respond('perm-Bash', { optionId: 'allow' }), /这条请求已经不在了/);
    assert.throws(() => h.session.respond('perm-AskUserQuestion', { optionId: '方案 B' }), /这条请求已经不在了/);
    assert.equal(h.sent.length, 1, '只发出过那一条消息；没有替人给提供方发任何答复');
  });

  it('答过的请求不再挂着：回合结束时没有多余的撤回', () => {
    const h = pure();
    h.session.write('跑一下');
    h.session.handleLine(askLine('perm-Bash', 'Bash', { command: 'npm test' }));
    h.session.respond('perm-Bash', { optionId: 'deny' });
    h.session.handleLine(abortedResult);
    assert.deepEqual(ofType(h.events, 'request.cancelled'), []);
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'interrupted' }]);
  });

  it('进程直接退出：不逐条报撤回。那条路留给上层按“会话退出”收尾，不重复记账', () => {
    const h = pure();
    h.session.write('跑一下');
    h.session.handleLine(askLine('perm-Bash', 'Bash', { command: 'npm test' }));
    h.session.finish({ exitCode: 1, signal: null, error: 'boom' });
    assert.deepEqual(ofType(h.events, 'request.cancelled'), []);
    assert.deepEqual(
      h.events.slice(1).map((event) => event.type),
      ['turn.ended', 'exited'],
    );
  });

  it('真实子进程：审批挂着时按停止，上层会收到这条请求的撤回', async (t) => {
    const h = startPeer(t);
    h.session.write('use-tool');
    const asked = await waitFor(h.events, (event) => event.type === 'permission.request', '审批请求');
    if (asked.type !== 'permission.request') throw new Error('等到的不是审批请求');
    h.session.interrupt();
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'request.cancelled'), [{ type: 'request.cancelled', requestId: asked.requestId }]);
    assert.ok(
      h.events.findIndex((event) => event.type === 'request.cancelled') < h.events.findIndex(turnEnded),
      '先撤回，再说回合结束',
    );
    assert.equal(h.session.alive, true, '被打断的是回合，会话还在');
  });

  it('不是额度或限流的出错重试：只提示一句它自己会接着重试，数字与说法取自这一帧；帧里没有的就不编', () => {
    const h = pure();
    h.session.write('跑一下');
    h.session.handleLine(
      retryLine({ attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 500, error: 'internal_error' }),
    );
    assert.deepEqual(h.events, [
      { type: 'notice', message: '提供方刚才出错了（500 internal_error），它自己会接着重试：第 2 次，最多 10 次' },
    ]);
    h.session.handleLine(retryLine({}));
    assert.deepEqual(h.events.at(-1), { type: 'notice', message: '提供方刚才出错了，它自己会接着重试' });
    assert.deepEqual(ofType(h.events, 'error'), [], '不是错误：这一轮还没结束');
  });

  it('额度或限流的重试仍然只报一次限流，不另加提示；没有进行中的回合时什么都不报', () => {
    const h = pure();
    h.session.handleLine(retryLine({ attempt: 1, max_retries: 10, error_status: 429, error: 'rate_limit' }));
    assert.deepEqual(h.events, [], '还没有进行中的回合');
    h.session.write('跑一下');
    // 第一帧是录制样本的原样；第二帧按同一形状写。
    h.session.handleLine(
      JSON.stringify({
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 526,
        error_status: 429,
        error: 'rate_limit',
        session_id: 'b8eed9d2-ed85-48fb-a4f2-316f6a0b1117',
        uuid: '593bcdde-73d4-42c5-857a-49bc8054f108',
      }),
    );
    h.session.handleLine(retryLine({ attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 429, error: 'rate_limit' }));
    assert.deepEqual(h.events, [{ type: 'rateLimited', resetAt: null }]);
  });
});

describe('契约 v1 对齐：启动参数', () => {
  it('模式与恢复标识以 StartSessionInput 为准：命令行按它选，并带上 --resume 与提示通道', async (t) => {
    const h = startPeer(t, { mode: 'autoAcceptEdits' as PermissionMode, resumeSessionId: 'sess-7' });
    await waitUntil(() => h.argv().length > 0, '对端记下启动参数');
    const argv = h.argv();
    assert.equal(flagValue(argv, '--permission-mode'), 'acceptEdits');
    assert.deepEqual(argv.slice(-2), ['--resume', 'sess-7']);
    assert.equal(argv.includes('--permission-prompt-tool'), true, '不是完全访问，就必须有提示通道');
    await waitUntil(() => h.session.sessionId === 'sess-7', 'init 帧里的会话标识');
    assert.deepEqual(ofType(h.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'sess-7' }], '会话标识经事件交给编排器存起来');
  });

  it('StartSessionInput 要完全访问时不带提示通道；什么都不给就是监督', async (t) => {
    // security-allow(mode-candidate): 测试在线程显式选了完全访问时才用这个值，核对的是不给模式时仍是监督
    const full = startPeer(t, { mode: 'fullAccess' as PermissionMode });
    await waitUntil(() => full.argv().length > 0, '对端记下启动参数');
    assert.equal(full.argv().includes('--permission-prompt-tool'), false);
    // security-allow(skip-permissions): 测试在断言完全访问模式才映射到这个值，默认监督不会出现它
    assert.equal(flagValue(full.argv(), '--permission-mode'), 'bypassPermissions');

    const bare = startPeer(t);
    await waitUntil(() => bare.argv().length > 0, '对端记下启动参数');
    assert.equal(flagValue(bare.argv(), '--permission-mode'), 'default');
    assert.equal(bare.argv().includes('--resume'), false);
  });

  it('不实现 setMode：命令行的模式在启动时就定下了，做不到即时切换就不假装（FR-PRM-08）', () => {
    const h = pure();
    assert.equal('setMode' in h.session, false);
  });

  it('请求类别与确切的命令、文件路径：命令、改文件、其他', () => {
    assert.deepEqual(permissionMeta('Bash', { command: 'ls -la' }), { kind: 'command', detail: { command: ['ls -la'], paths: null } });
    assert.deepEqual(permissionMeta('Write', { file_path: '/tmp/a' }), { kind: 'fileEdit', detail: { command: null, paths: ['/tmp/a'] } });
    assert.deepEqual(permissionMeta('Edit', { notebook_path: '/tmp/n' }), { kind: 'fileEdit', detail: { command: null, paths: ['/tmp/n'] } });
    assert.deepEqual(permissionMeta('mcp__x__y', { command: 'go' }), { kind: 'command', detail: { command: ['go'], paths: null } });
    // 读文件不是改文件：路径照样给，类别不乱标。
    assert.deepEqual(permissionMeta('Read', { file_path: '/tmp/a' }), { kind: 'other', detail: { command: null, paths: ['/tmp/a'] } });
    assert.deepEqual(permissionMeta('Whatever', 'not-an-object'), { kind: 'other', detail: { command: null, paths: null } });
  });
});

describe('适配器接口：能力静态声明，不捆绑程序（FR-PRV-01、19）', () => {
  const PACKAGE = join(FIXTURES, '..', '..');
  const REPO = join(PACKAGE, '..', '..');

  /** Mach-O（含通用二进制）、ELF、Windows PE 的开头。 */
  const EXECUTABLE_MAGIC = [
    [0xcf, 0xfa, 0xed, 0xfe],
    [0xca, 0xfe, 0xba, 0xbe],
    [0x7f, 0x45, 0x4c, 0x46],
    [0x4d, 0x5a],
  ];

  const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return filesUnder(path);
      return entry.isFile() ? [path] : [];
    });

  it('FR-PRV-01 能力在构造时就定下，是数据不是函数：每次拿到的是同一份，每一项都明确写了有或没有', () => {
    const capabilities = claudeAdapter.capabilities;
    assert.equal(capabilities, CLAUDE_CAPABILITIES);
    assert.equal(createClaudeAdapter().capabilities, capabilities, '同一个驱动的两份实例声明同一份能力');
    assert.equal(Object.values(capabilities).some((value) => typeof value === 'function'), false, '没有边算边给的字段');
    for (const key of [
      'detectsTurnEnds',
      'structuredRequests',
      'reportsUsage',
      'supportsFork',
      'supportsRollback',
      'supportsImageInput',
      'supportsResume',
    ] as const) {
      assert.equal(typeof capabilities[key], 'boolean', key);
    }
    assert.equal(capabilities.output, 'structured');
    assert.deepEqual(capabilities.permissionModes, ['supervised', 'autoAcceptEdits', 'fullAccess'], '没核实的模式不列（DP-3）');
    assert.equal(capabilities.supportsPlan, true);
    for (const key of ['supportsSteer', 'supportsQueue', 'supportsSubagents'] as const) {
      assert.equal(capabilities[key], undefined, key);
    }
  });

  it('FR-PRV-19 这个包不捆绑任何官方命令行：只依赖本仓库的包，没有任何可执行文件', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const dependencies = Object.keys(manifest.dependencies ?? {});
    assert.equal(dependencies.length > 0, true, '这个包应该依赖契约与 provider-core 的类型');
    for (const name of dependencies) {
      assert.match(name, /^@marina\//, `不该依赖官方程序的 SDK 或任何第三方包：${name}`);
      const linked = join(REPO, 'node_modules', name);
      if (existsSync(linked)) {
        assert.equal(realpathSync(linked), realpathSync(join(REPO, 'packages', name.slice('@marina/'.length))), `${name} 必须是本仓库的工作区包`);
      }
    }

    const files = filesUnder(PACKAGE);
    assert.equal(files.length > 10, true);
    for (const file of files) {
      const head = readFileSync(file).subarray(0, 4);
      for (const magic of EXECUTABLE_MAGIC) {
        assert.equal(head.equals(Buffer.from(magic)), false, `${file} 看起来是二进制程序`);
      }
      assert.equal(statSync(file).mode & 0o111, 0, `${file} 不该带可执行位`);
    }
  });

  it('FR-PRV-19 驱动启动的就是交给它的那个可执行文件，自己不带、不另找程序', async (t) => {
    const h = startPeer(t);
    const started = await waitFor(h.events, (event) => event.type === 'started', 'started');
    if (started.type !== 'started') throw new Error(`等到的不是 started：${started.type}`);
    await waitUntil(() => h.argv().length > 0, '对端记下启动参数');
    // 对端经壳脚本 exec 而来，进程号不变：启动的就是放在临时目录里的那个假程序。
    assert.equal(started.pid, h.peerPid());
    // 驱动只在命令后面加自己的协议参数，不会替换或追加别的程序。
    const argv = h.argv();
    assert.equal(argv[0], '-p');
    assert.deepEqual(argv.slice(0, 5), ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json']);
  });
});
