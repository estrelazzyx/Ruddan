import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDomainState } from './domain.ts';
import { createFakeClock } from './fake-clock.ts';
import { createScriptedPort, settle, threadEvent } from './testing.ts';
import { PortError, type ThreadSummaryLike } from './types.ts';

interface Thread extends ThreadSummaryLike {
  status: string;
}

const thread = (id: string, updatedAt: number, status: string): Thread => ({ id, updatedAt, lastSeq: updatedAt, status });
const statusOf = (domain: ReturnType<typeof createDomainState>): string => (domain.threads()[0] as Thread | undefined)?.status ?? '（没有线程）';

describe('领域状态：离线缓存可读，但不覆盖更新的实时数据（FR-RMT-16）', () => {
  it('快照打底：load 之后列表可读；断线后仍然读得到，断线时的 load 立刻失败', async () => {
    const p = createScriptedPort((method) =>
      method === 'thread.list'
        ? { threads: [thread('A', 5, 'running'), thread('B', 3, 'idle')] }
        : method === 'inbox.list'
          ? { items: [{ id: 'i1', threadId: 'A', updatedAt: 4 }] }
          : {},
    );
    const domain = createDomainState({ port: p.port, autoLoad: false });
    await domain.load();
    assert.deepEqual(domain.threads().map((entry) => entry.id), ['A', 'B']);
    assert.deepEqual(domain.inbox().map((entry) => entry.id), ['i1']);
    let changes = 0;
    domain.onChange(() => {
      changes += 1;
    });
    p.setStatus('reconnecting');
    assert.deepEqual(domain.threads().map((entry) => entry.id), ['A', 'B']);
    await assert.rejects(domain.load(), (error: unknown) => error instanceof PortError && error.code === 'offline');
    assert.equal(domain.threads().length, 2);
    assert.equal(changes, 0);
  });

  it('拿到更新的快照后旧状态被替换；更旧的快照不会把它顶回去', async () => {
    let threads = [thread('A', 5, 'running')];
    const p = createScriptedPort((method) => (method === 'thread.list' ? { threads } : { items: [] }));
    const domain = createDomainState({ port: p.port, autoLoad: false });
    await domain.load();
    assert.equal(statusOf(domain), 'running');
    threads = [thread('A', 7, 'idle')];
    await domain.load();
    assert.equal(statusOf(domain), 'idle');
    // 一份迟到的旧快照。
    threads = [thread('A', 5, 'running')];
    await domain.load();
    assert.equal(statusOf(domain), 'idle');
  });

  it('旧请求的响应不覆盖已经应用的新快照', async () => {
    const resolvers: ((value: unknown) => void)[] = [];
    const p = createScriptedPort(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const domain = createDomainState({ port: p.port, autoLoad: false });
    const first = domain.load();
    const second = domain.load();
    await settle();
    // 两次 load 各发出线程与待办两个请求，后发出的两个排在后面。
    assert.equal(resolvers.length, 4);
    resolvers[3]?.({ items: [] });
    resolvers[2]?.({ threads: [thread('A', 9, 'idle')] });
    await second;
    assert.equal(statusOf(domain), 'idle');
    resolvers[1]?.({ items: [] });
    resolvers[0]?.({ threads: [thread('A', 1, 'running')] });
    await first;
    assert.equal(statusOf(domain), 'idle');
  });

  it('「有变化」的通知触发重新拉取；短时间内的多次合并成一次', async () => {
    let threads = [thread('A', 5, 'running')];
    const clock = createFakeClock();
    const p = createScriptedPort((method) => (method === 'thread.list' ? { threads } : { items: [] }));
    const domain = createDomainState({
      port: p.port,
      autoLoad: false,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    await domain.load();
    const before = p.calls.length;
    for (let i = 0; i < 10; i += 1) p.push({ threadId: 'A' }, 'thread.changed');
    p.push(threadEvent('A', 6, 'thread.state'));
    p.push({ threadId: 'A' }, 'inbox.changed');
    // 普通的输出增量不改变摘要，不触发重新拉取。
    p.push(threadEvent('A', 7, 'text.delta'));
    assert.equal(clock.pending(), 1);
    await clock.advance(49);
    assert.equal(p.calls.length, before);
    threads = [thread('A', 6, 'idle')];
    await clock.advance(1);
    assert.equal(p.calls.length - before, 2);
    assert.equal(statusOf(domain), 'idle');
  });

  it('连上之后自动拉一次快照；创建时不拉', async () => {
    const p = createScriptedPort((method) => (method === 'thread.list' ? { threads: [thread('A', 1, 'idle')] } : { items: [] }));
    const domain = createDomainState({ port: p.port });
    assert.equal(p.calls.length, 0);
    p.setStatus('connected');
    await settle();
    assert.equal(p.calls.length, 2);
    assert.equal(domain.threads().length, 1);
  });

  it('列表的形状不合法时以 protocol 失败，缓存保持原样', async () => {
    let broken = false;
    const p = createScriptedPort((method) => {
      if (broken) return { 不对: true };
      return method === 'thread.list' ? { threads: [thread('A', 1, 'idle')] } : { items: [] };
    });
    const domain = createDomainState({ port: p.port, autoLoad: false });
    await domain.load();
    broken = true;
    await assert.rejects(domain.load(), (error: unknown) => error instanceof PortError && error.code === 'protocol');
    assert.equal(domain.threads().length, 1);
  });

  it('线程事件经续传引擎按序交付', async () => {
    const p = createScriptedPort();
    const events = [threadEvent('A', 1), threadEvent('A', 2)];
    p.respond((method) => (method === 'thread.subscribe' ? { events, hasMore: false } : {}));
    const domain = createDomainState({ port: p.port, autoLoad: false });
    const seen: number[] = [];
    domain.subscribe('A', (event) => seen.push(event.seq));
    await settle();
    assert.deepEqual(seen, [1, 2]);
    assert.equal(domain.engine.isLive('A'), true);
  });
});
