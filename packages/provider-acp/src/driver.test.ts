import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { ACP_CAPABILITIES, ACP_CLIENT, createAcpAdapter, startAcpProcess } from './driver.ts';
import type { AcpSession } from './session.ts';

const PEER = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'fake-acp-agent.mjs');

interface PeerLogEntry {
  got?: { method?: string; params?: Record<string, unknown> };
  answer?: unknown;
  cancel?: boolean;
  close?: boolean;
  broken?: string;
}

interface Harness {
  session: AcpSession;
  events: ProviderEvent[];
  dir: string;
  read: () => PeerLogEntry[];
}

/** 起一个真的子进程（假 ACP 智能体），收集驱动发出的事件与对端收到的东西。 */
function start(t: TestContext, options: { resumeSessionId?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'marina-provider-acp-'));
  const logFile = join(dir, 'peer.log');
  const events: ProviderEvent[] = [];
  const session = startAcpProcess(
    {
      threadId: 't1',
      command: [process.execPath, PEER],
      cwd: dir,
      env: { FAKE_ACP_LOG: logFile },
      resumeSessionId: options.resumeSessionId ?? null,
    },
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
const asked = (event: ProviderEvent): boolean => event.type === 'permission.request';
const exited = (event: ProviderEvent): boolean => event.type === 'exited';

describe('ACP 驱动：起真实的子进程跑通整条链路（FR-PRV-02、13）', () => {
  it('FR-PRV-13 能力声明如实：只声明监督与自动接受编辑，不声明插话与厂商能力', () => {
    assert.deepEqual(ACP_CAPABILITIES.permissionModes, ['supervised', 'autoAcceptEdits']);
    assert.equal(ACP_CAPABILITIES.output, 'structured');
    assert.equal(ACP_CAPABILITIES.structuredRequests, true);
    assert.equal(ACP_CAPABILITIES.detectsTurnEnds, true);
    assert.equal(ACP_CAPABILITIES.supportsSteer, false);
    assert.equal(ACP_CAPABILITIES.supportsQueue, true);
    assert.equal(ACP_CAPABILITIES.supportsFork, false);
    assert.equal(ACP_CAPABILITIES.supportsImageInput, false);
    assert.equal(createAcpAdapter().id, 'acp');
    assert.deepEqual({ ...ACP_CLIENT }, { name: 'marina', version: '0.1.0' });
  });

  it('FR-PRV-02 对话：握手、建会话、发提示、收到文本与用量，进程留着可以接着聊', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '会话就绪');
    assert.deepEqual(ofType(h.events, 'session.ready'), [{ type: 'session.ready', sessionId: 'fake-session-1' }]);
    assert.equal(ofType(h.events, 'started').length, 1);

    h.session.write('hello');
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'completed' }]);
    assert.deepEqual(texts(h.events), ['你好！']);
    assert.deepEqual(ofType(h.events, 'usage'), [{ type: 'usage', inputTokens: 5, outputTokens: 2 }]);
    assert.equal(h.session.alive, true, '回合结束后进程还在');

    const methods = h.read()
      .map((entry) => entry.got?.method)
      .filter((method): method is string => typeof method === 'string');
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);
  });

  it('FR-PRM-03 权限往返：请求带着类别、命令与选项到上层，答复原样送回智能体', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '会话就绪');
    h.session.write('需要许可');
    const ask = await waitFor(h.events, asked, '权限请求');
    assert.equal(ask.type, 'permission.request');
    if (ask.type === 'permission.request') {
      assert.deepEqual(
        { requestId: ask.requestId, kind: ask.kind, command: ask.detail?.command, paths: ask.detail?.paths, outcomes: ask.optionOutcomes },
        {
          requestId: 'call-1',
          kind: 'command',
          command: ['npm', 'test'],
          paths: ['src/a.ts'],
          outcomes: { yes: 'allow', no: 'deny' },
        },
      );
    }

    h.session.respond('call-1', { optionId: 'yes' });
    await waitFor(h.events, turnEnded, '回合结束');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'completed' }]);
    assert.deepEqual(texts(h.events), ['先问一下许可。', '好的，开始跑测试。']);
    const answer = h.read().find((entry) => entry.answer !== undefined)?.answer;
    assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: 'yes' } });
  });

  it('FR-PRV-02 恢复：把提供方的会话标识带给智能体，续接原来的对话', async (t) => {
    const h = start(t, { resumeSessionId: 's-old' });
    await waitFor(h.events, ready, '会话就绪');
    assert.deepEqual(ofType(h.events, 'session.ready'), [{ type: 'session.ready', sessionId: 's-old' }]);
    const load = h.read().find((entry) => entry.got?.method === 'session/load');
    assert.deepEqual(load?.got?.params?.sessionId, 's-old');
  });

  it('FR-PRV-06 中断与结束：取消当前回合会告知智能体；kill 之后进程退出且事件如实', async (t) => {
    const h = start(t);
    await waitFor(h.events, ready, '会话就绪');
    h.session.write('慢一点');
    await waitFor(h.events, (event) => event.type === 'text.delta', '回合开始');
    h.session.interrupt();
    await waitFor(h.events, (event) => event.type === 'turn.ended', '中断收尾');
    assert.deepEqual(ofType(h.events, 'turn.ended'), [{ type: 'turn.ended', reason: 'interrupted' }]);
    assert.equal(h.read().some((entry) => entry.cancel === true), true, '智能体收到了 session/cancel');

    h.session.kill();
    await waitFor(h.events, exited, '进程退出');
    assert.equal(h.session.alive, false);
  });
});
