import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import {
  CLAUDE_CAPABILITIES,
  buildClaudeCommand,
  claudeAdapter,
  createClaudeAdapter,
  startClaudeProcess,
  type ClaudeAdapterOptions,
} from './driver.ts';
import type { ClaudeSession } from './session.ts';

const PEER = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'fake-claude.mjs');
const BASE_FLAGS = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'];

interface PeerLogEntry {
  argv?: string[];
  got?: unknown;
  decision?: string;
  updated_input?: unknown;
  message?: string;
}

interface StartOptions extends ClaudeAdapterOptions {
  peerEnv?: Record<string, string>;
  command?: string[];
  env?: Record<string, string>;
}

/** 起一个真的子进程（假 claude），收集驱动发出的事件与对端收到的东西。 */
function start(t: TestContext, options: StartOptions = {}): Harness {
  const { peerEnv, command, env, ...adapterOptions } = options;
  const dir = mkdtempSync(join(tmpdir(), 'marina-provider-claude-'));
  const logFile = join(dir, 'peer.log');
  // 驱动把协议参数紧跟在程序后面（真实场景里程序就是 claude 可执行文件），
  // 所以假 claude 必须自己就是可执行文件：经一个壳脚本转到 node。
  const peer = join(dir, 'fake-claude');
  writeFileSync(peer, `#!/bin/sh\nexec "${process.execPath}" "${PEER}" "$@"\n`, { mode: 0o755 });
  const events: ProviderEvent[] = [];
  const session = startClaudeProcess(
    {
      threadId: 't1',
      command: command ?? [peer],
      cwd: dir,
      env: { ...(peerEnv ?? {}), FAKE_CLAUDE_LOG: logFile, ...(env ?? {}) },
    },
    (event) => events.push(event),
    adapterOptions,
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

interface Harness {
  session: ClaudeSession;
  events: ProviderEvent[];
  dir: string;
  read: () => PeerLogEntry[];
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

const turnEnded = (event: ProviderEvent): boolean => event.type === 'turn.ended';

/** 等某个不是事件的条件成立（例如对端的 init 帧到了）。 */
async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`等不到：${what}`);
}
const permissionAsked = (event: ProviderEvent): boolean => event.type === 'permission.request' || event.type === 'question';
const exited = (event: ProviderEvent): boolean => event.type === 'exited';
/** 命令行里某个参数后面跟着的值。 */
const flagValue = (command: readonly string[], flag: string): string | undefined => command[command.indexOf(flag) + 1];

describe('Claude 驱动：起真实的子进程跑通整条链路（FR-PRV-02、13）', () => {
  it('对话：发一条消息，收到文本、用量与回合结束；进程留着，可以接着聊', async (t) => {
    const h = start(t);
    await waitFor(h.events, (event) => event.type === 'started', 'started');
    assert.deepEqual(ofType(h.events, 'started').length, 1);
    // started 在进程一起来就发出；会话标识要等对端的 init 帧。
    await waitUntil(() => h.session.sessionId !== null, 'init 帧里的会话标识');
    assert.equal(h.session.sessionId, 'sess-default', 'init 帧里的会话标识被记了下来');

    h.session.write('hello');
    assert.deepEqual(await waitFor(h.events, turnEnded, '回合结束'), { type: 'turn.ended', reason: 'completed' });
    assert.deepEqual(texts(h.events), ['你好！']);
    assert.deepEqual(ofType(h.events, 'usage'), [{ type: 'usage', model: 'fake-model', inputTokens: 110, outputTokens: 5, cachedTokens: 100 }]);
    assert.equal(h.session.alive, true, '回合结束后进程还在，等着下一条消息');

    const log = h.read();
    assert.deepEqual(log[0]?.argv, [...BASE_FLAGS, '--permission-prompt-tool', 'stdio', '--permission-mode', 'default']);
    assert.deepEqual(log[1]?.got, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } });

    h.session.write('再来一轮');
    await waitFor(h.events, (event) => ofType(h.events, 'turn.ended').length === 2, '第二个回合结束');
    assert.deepEqual(texts(h.events), ['你好！', 'echo:再来一轮']);
  });

  it('审批：工具调用要先经人批准，卡片上是要执行的命令；批准后继续', async (t) => {
    const h = start(t);
    h.session.write('use-tool');
    assert.deepEqual(await waitFor(h.events, permissionAsked, '审批请求'), {
      type: 'permission.request',
      requestId: 'perm-Bash',
      summary: 'Bash npm test',
      kind: 'command',
      detail: { command: ['npm test'], paths: null },
      optionOutcomes: { allow: 'allow', deny: 'deny' },
      options: [
        { id: 'allow', label: '允许' },
        { id: 'deny', label: '拒绝' },
      ],
    });
    assert.deepEqual(ofType(h.events, 'tool.call'), [{ type: 'tool.call', callId: 'toolu-Bash', name: 'Bash', summary: 'Bash npm test', input: JSON.stringify({ command: 'npm test', description: 'run tests' }) }]);
    assert.equal(ofType(h.events, 'turn.ended').length, 0, '人还没答复，回合不结束');

    h.session.respond('perm-Bash', { optionId: 'allow' });
    assert.deepEqual(await waitFor(h.events, turnEnded, '回合结束'), { type: 'turn.ended', reason: 'completed' });
    assert.equal(h.read().find((entry) => entry.decision !== undefined)?.decision, 'allow');
    assert.deepEqual(texts(h.events), ['测试通过']);
  });

  it('拒绝：用文字答复等于拒绝并给出反馈，文字原样交给智能体（FR-PRM-05）', async (t) => {
    const h = start(t);
    h.session.write('use-tool');
    await waitFor(h.events, permissionAsked, '审批请求');
    h.session.respond('perm-Bash', { text: '别跑测试，先看看' });
    await waitFor(h.events, turnEnded, '回合结束');
    const answer = h.read().find((entry) => entry.decision !== undefined);
    assert.equal(answer?.decision, 'deny');
    assert.equal(answer?.message, '别跑测试，先看看');
    assert.throws(() => h.session.respond('perm-Bash', { optionId: 'allow' }), /已经不在了/, '同一条请求只能答复一次');
  });

  it('审批请求的另一个子类型名（permission_prompt）也认', async (t) => {
    const h = start(t, { peerEnv: { FAKE_CLAUDE_ASK_SUBTYPE: 'permission_prompt' } });
    h.session.write('use-tool');
    const ask = await waitFor(h.events, permissionAsked, '审批请求');
    assert.equal(ask.type, 'permission.request');
    h.session.respond('perm-Bash', { optionId: 'deny' });
    assert.deepEqual(await waitFor(h.events, turnEnded, '回合结束'), { type: 'turn.ended', reason: 'completed' });
    assert.equal(h.read().find((entry) => entry.decision !== undefined)?.decision, 'deny');
  });

  it('提问：选项原样来自提供方，回答后把所选的选项交还（FR-INB-11）', async (t) => {
    const h = start(t);
    h.session.write('ask');
    assert.deepEqual(await waitFor(h.events, permissionAsked, '提问'), {
      type: 'question',
      requestId: 'perm-AskUserQuestion',
      text: '用哪个方案？',
      options: [
        { id: '方案 A', label: '方案 A' },
        { id: '方案 B', label: '方案 B' },
      ],
    });
    assert.throws(() => h.session.respond('perm-AskUserQuestion', { optionId: '方案 C' }), /这个选项不在问题里/);
    h.session.respond('perm-AskUserQuestion', { optionId: '方案 B' });
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(h.read().find((entry) => entry.updated_input !== undefined)?.updated_input, {
      questions: [
        {
          question: '用哪个方案？',
          header: '方案',
          options: [
            { label: '方案 A', description: '稳' },
            { label: '方案 B', description: '快' },
          ],
          multiSelect: false,
        },
      ],
      answers: { '用哪个方案？': ['方案 B'] },
    });
  });

  it('停止：中断请求让回合以“被中断”结束（FR-PRV-05、06）', async (t) => {
    const h = start(t);
    h.session.write('hang');
    await waitFor(h.events, (event) => event.type === 'text.delta', '第一段文本');
    h.session.interrupt();
    assert.deepEqual(await waitFor(h.events, turnEnded, '回合结束'), { type: 'turn.ended', reason: 'interrupted' });
    assert.equal(h.session.alive, true, '中断的是回合，不是进程');
    assert.equal(h.read().some((entry) => (entry.got as { request?: { subtype?: string } } | undefined)?.request?.subtype === 'interrupt'), true);
  });

  it('停止：命令行不认中断请求时，退回给进程发中断信号', async (t) => {
    const h = start(t, { peerEnv: { FAKE_CLAUDE_NO_INTERRUPT: '1' } });
    h.session.write('hang');
    await waitFor(h.events, (event) => event.type === 'text.delta', '第一段文本');
    h.session.interrupt();
    assert.deepEqual(await waitFor(h.events, turnEnded, '回合结束'), { type: 'turn.ended', reason: 'interrupted' });
    assert.deepEqual(
      ofType(h.events, 'turn.ended').map((event) => event.reason),
      ['interrupted'],
      '中断不算出错',
    );
  });

  it('出错与限流：结果帧里带着原因；限流重试在同一个回合里只报一次（FR-PRV-07）', async (t) => {
    const failed = start(t);
    failed.session.write('fail');
    assert.deepEqual(await waitFor(failed.events, turnEnded, '回合结束'), {
      type: 'turn.ended',
      reason: 'error',
      message: 'Error: something broke',
    });

    const limited = start(t);
    limited.session.write('limit');
    await waitFor(limited.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(limited.events, 'rateLimited'), [{ type: 'rateLimited', resetAt: null }]);
    assert.deepEqual(ofType(limited.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'completed' }], '提供方自己重试成功了');
  });

  it('进程崩溃：没有结果就退出了，如实报错并带上 stderr 的末尾；之后不能再写（FR-PRV-06）', async (t) => {
    const h = start(t);
    h.session.write('crash');
    const ended = await waitFor(h.events, turnEnded, '回合结束');
    assert.equal(ended.type, 'turn.ended');
    assert.equal(ended.type === 'turn.ended' ? ended.reason : '', 'error');
    assert.match(ended.type === 'turn.ended' && ended.message !== undefined ? ended.message : '', /退出码 3/);
    assert.match(ended.type === 'turn.ended' && ended.message !== undefined ? ended.message : '', /fatal: boom/);
    assert.deepEqual(await waitFor(h.events, exited, 'exited'), { type: 'exited', exitCode: 3, signal: null });
    assert.equal(h.session.alive, false);
    assert.throws(() => h.session.write('再来'), /会话已经结束/);
    assert.throws(() => h.session.respond('perm-Bash', { optionId: 'allow' }), /会话已经结束/);
  });

  it('不是 JSON 的行、不往前传的帧都不影响对话', async (t) => {
    const h = start(t);
    h.session.write('noise');
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(texts(h.events), ['噪声之后']);
    assert.deepEqual(ofType(h.events, 'tool.call'), [], '工具结果不冒充工具调用');
  });

  it('恢复：记住提供方的会话标识，重启后带 --resume 接着聊（FR-THR-07）', async (t) => {
    const before = start(t, {
      env: { FAKE_CLAUDE_SESSION: 'sess-42' },
    });
    await waitUntil(() => before.events.some((event) => event.type === 'session.ready'), 'session.ready');
    assert.deepEqual(ofType(before.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'sess-42' }]);
    assert.equal(before.read()[0]?.argv?.includes('--resume'), false, '第一次是新会话');

    const after = start(t, {
      resumeTokenFor: (threadId) => (threadId === 't1' ? 'sess-42' : null),
      env: { FAKE_CLAUDE_SESSION: 'ignored' },
    });
    await waitUntil(() => after.session.sessionId === 'sess-42', 'init 帧里的会话标识');
    const argv = after.read()[0]?.argv ?? [];
    assert.deepEqual(argv.slice(-2), ['--resume', 'sess-42']);
    after.session.write('hello');
    await waitFor(after.events, turnEnded, '回合结束');
    assert.equal(after.session.sessionId, 'sess-42', '恢复后对端报的还是原来那个会话');
  });

  it('环境变量：默认加在服务进程环境之上；标明是完整环境时，就只传给定的那些', async (t) => {
    const previous = process.env.FAKE_SERVER_SECRET;
    process.env.FAKE_SERVER_SECRET = 'sk-test-server-secret';
    t.after(() => {
      if (previous === undefined) delete process.env.FAKE_SERVER_SECRET;
      else process.env.FAKE_SERVER_SECRET = previous;
    });

    const merged = start(t, { env: { FAKE_EXTRA: 'x' } });
    merged.session.write('echo-env');
    await waitFor(merged.events, turnEnded, '回合结束');
    assert.equal(texts(merged.events)[0], 'PATH=y SECRET=y EXTRA=x');

    const complete = start(t, { envIsComplete: true, env: { FAKE_EXTRA: 'x' } });
    complete.session.write('echo-env');
    await waitFor(complete.events, turnEnded, '回合结束');
    assert.equal(texts(complete.events)[0], 'PATH=n SECRET=n EXTRA=x', '服务进程里的密钥没有流进子进程');
  });

  it('结束会话：进程被收掉，没等到结果的消息算作被中断', async (t) => {
    const h = start(t);
    h.session.write('hang');
    await waitFor(h.events, (event) => event.type === 'text.delta', '第一段文本');
    h.session.kill();
    await waitFor(h.events, exited, 'exited');
    assert.equal(h.session.alive, false);
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'interrupted' }], '是我们结束的，算中断');
    const exit = ofType(h.events, 'exited')[0];
    assert.equal(exit?.signal, 15, '进程是被 SIGTERM 收掉的');
  });

  it('起不了进程时如实报告，不假装会话还在', async (t) => {
    const h = start(t, { command: [join(tmpdir(), 'marina-no-such-claude')] });
    const exit = await waitFor(h.events, exited, 'exited');
    assert.deepEqual(exit, { type: 'exited', exitCode: -1, signal: null });
    assert.equal(h.session.alive, false);
  });
});

describe('Claude 驱动：命令行的组成与能力声明', () => {
  const input = { threadId: 't1', command: ['/opt/claude', '--model', 'sonnet'], cwd: '/tmp' };

  it('默认监督；其余模式按线程的选择映射；没核实的“自动”回落到监督（FR-PRM-02、06）', () => {
    assert.deepEqual(buildClaudeCommand(input, 'supervised', null), [
      '/opt/claude',
      ...BASE_FLAGS,
      '--permission-prompt-tool',
      'stdio',
      '--permission-mode',
      'default',
      '--model',
      'sonnet',
    ]);
    assert.equal(flagValue(buildClaudeCommand(input, 'autoAcceptEdits', null), '--permission-mode'), 'acceptEdits');
    assert.equal(flagValue(buildClaudeCommand(input, 'auto', null), '--permission-mode'), 'default');
    // 完全访问只在线程选了这个模式时才给，并且不需要提示通道。
    const full = buildClaudeCommand(input, 'fullAccess', null);
    assert.equal(full.includes('--permission-prompt-tool'), false);
    // security-allow(skip-permissions): 测试在断言完全访问模式才映射到这个值，默认监督不会出现它
    assert.equal(full.includes('bypassPermissions'), true);
    // 不带接线选项的驱动一律监督。
    assert.equal(claudeAdapter.capabilities, CLAUDE_CAPABILITIES);
    assert.equal(claudeAdapter.id, 'claude');
  });

  it('跳过审批的参数一律不许写进命令，哪怕是完全访问模式；驱动负责的参数也不许配置', () => {
    for (const mode of ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as const) {
      assert.throws(
        // security-allow(skip-permissions): 测试在断言这个参数会被拒绝，不是在预填
        () => buildClaudeCommand({ ...input, command: ['/opt/claude', '--dangerously-skip-permissions'] }, mode, null),
        /不能带跳过审批的参数/,
      );
    }
    for (const flag of ['--permission-mode', '--resume', '--output-format', '-p']) {
      assert.throws(() => buildClaudeCommand({ ...input, command: ['/opt/claude', flag, 'x'] }, 'supervised', null), /由驱动负责/);
    }
    assert.deepEqual(buildClaudeCommand(input, 'supervised', 'sess-9').slice(-2), ['--resume', 'sess-9']);
    assert.throws(() => buildClaudeCommand({ ...input, command: [] }, 'supervised', null), /command is empty/);
  });

  it('能力声明如实：没核实的“自动”模式、分叉、回滚都不声明（DP-3）', () => {
    assert.deepEqual([...CLAUDE_CAPABILITIES.permissionModes], ['supervised', 'autoAcceptEdits', 'fullAccess']);
    assert.equal(CLAUDE_CAPABILITIES.supportsFork, false);
    assert.equal(CLAUDE_CAPABILITIES.supportsRollback, false);
    assert.equal(CLAUDE_CAPABILITIES.output, 'structured');
    assert.equal(CLAUDE_CAPABILITIES.supportsResume, true);
    assert.equal(createClaudeAdapter({}).capabilities, CLAUDE_CAPABILITIES);
  });
});

it('FR-THR-01 模型参数在续接时保留，拒绝重复设置', () => {
  const input = { threadId: 't1', command: ['/opt/claude'], cwd: '/tmp', model: 'sonnet' };
  assert.equal(flagValue(buildClaudeCommand(input, 'supervised', 'previous'), '--model'), 'sonnet');
  assert.throws(() => buildClaudeCommand({ ...input, command: ['/opt/claude', '--model=other'] }, 'supervised', null), /重复指定/);
});
