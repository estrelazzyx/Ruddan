import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import { rigTerminal } from './testing/rig.ts';
import { TerminalStore } from './store.ts';
import type { TerminalRecord } from './types.ts';

function record(id: string, kind: 'agent' | 'user', threadId: string, extra: Partial<TerminalRecord> = {}): TerminalRecord {
  return {
    id,
    kind,
    threadId,
    pid: 100,
    cwd: '/work',
    command: ['/bin/sh'],
    cols: 80,
    rows: 24,
    createdAt: 1,
    endedAt: null,
    exitCode: null,
    exitSignal: null,
    endReason: null,
    ...extra,
  };
}

describe('终端会话的记录', () => {
  it('写入、读回，字段不丢', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('us_a', 'user', 't1', { command: ['/bin/zsh', '-l'], pid: 432 }));
    assert.deepEqual(store.get('us_a'), record('us_a', 'user', 't1', { command: ['/bin/zsh', '-l'], pid: 432 }));
    assert.equal(store.get('nope'), null);
  });

  it('同一个 id 再次写入以新的为准', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('agent:t1', 'agent', 't1', { pid: 1 }));
    store.upsert(record('agent:t1', 'agent', 't1', { pid: 2, endedAt: 9, exitCode: 3, exitSignal: null, endReason: 'exited' }));
    const stored = store.get('agent:t1');
    assert.equal(stored?.pid, 2);
    assert.equal(stored?.exitCode, 3);
    assert.equal(stored?.endReason, 'exited');
  });

  it('智能体的和用户的分开读：一个线程的智能体终端取最新的一条，用户终端按创建先后', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('agent:t1', 'agent', 't1', { pid: 1, endedAt: 5 }));
    // 同一个 id 再起一次：还是这一条，内容换成新的。
    store.upsert(record('agent:t1', 'agent', 't1', { pid: 2 }));
    assert.equal(store.agentOf('t1')?.pid, 2);
    assert.equal(store.agentOf('t2'), null);

    store.upsert(record('us_b', 'user', 't1', { createdAt: 3 }));
    store.upsert(record('us_a', 'user', 't1', { createdAt: 2 }));
    // 和 us_b 同一毫秒里开的：按插入先后，不靠随机的 id。
    store.upsert(record('us_d', 'user', 't1', { createdAt: 3 }));
    store.upsert(record('us_c', 'user', 't2', { createdAt: 4 }));
    assert.deepEqual(store.userTerminals('t1').map((item) => item.id), ['us_a', 'us_b', 'us_d'], '用户终端里没有智能体终端');
    assert.deepEqual(store.userTerminals('t2').map((item) => item.id), ['us_c']);
  });

  it('一个线程同时只能有一个活着的智能体终端，数据库层面保证', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('agent:t1', 'agent', 't1'));
    assert.throws(() => store.upsert(record('agent:t1-new', 'agent', 't1')), /UNIQUE constraint failed/);
    // 第一个结束之后，第二个才能进来。
    store.upsert(record('agent:t1', 'agent', 't1', { endedAt: 5, exitCode: 0, endReason: 'exited' }));
    store.upsert(record('agent:t1-new', 'agent', 't1'));
    assert.equal(store.agentOf('t1')?.id, 'agent:t1-new');
  });

  it('还活着的清单，可以只看一种', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('agent:t1', 'agent', 't1'));
    store.upsert(record('us_a', 'user', 't1'));
    store.upsert(record('us_b', 'user', 't1', { endedAt: 5, endReason: 'exited' }));
    assert.deepEqual(store.live().map((item) => item.id), ['agent:t1', 'us_a']);
    assert.deepEqual(store.live('user').map((item) => item.id), ['us_a']);
    assert.deepEqual(store.live('agent').map((item) => item.id), ['agent:t1']);
  });

  it('种类只有两种，别的写不进去', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    assert.throws(() => store.upsert({ ...record('x', 'user', 't1'), kind: 'robot' as 'user' }), /CHECK constraint failed/);
  });

  it('删掉之后读不到', (t) => {
    const store = new TerminalStore(rigTerminal(t).openDb());
    store.upsert(record('us_a', 'user', 't1'));
    store.remove('us_a');
    assert.equal(store.get('us_a'), null);
    store.remove('us_a');
  });

  it('记录在重新打开数据库之后还在', (t) => {
    const rig = rigTerminal(t);
    new TerminalStore(rig.openDb()).upsert(record('agent:t1', 'agent', 't1', { pid: 77 }));
    assert.equal(new TerminalStore(rig.openDb()).get('agent:t1')?.pid, 77);
  });

  it('别的领域模块的表各管各的，互不影响', (t) => {
    const db = rigTerminal(t).openDb();
    db.ensureSchema('something-else', ['CREATE TABLE other_table (id TEXT PRIMARY KEY)']);
    const store = new TerminalStore(db);
    store.upsert(record('us_a', 'user', 't1'));
    assert.equal(store.get('us_a')?.id, 'us_a');
    assert.equal((db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0, '不碰核心表自己的版本号');
  });
});

describe('Db 在事务里时不允许嵌套，模块的写入要跟着外层走', () => {
  it('在事务里写记录不会报错，并随外层一起回滚', (t) => {
    const db = rigTerminal(t).openDb();
    const store = new TerminalStore(db);
    assert.throws(() =>
      db.transaction(() => {
        store.upsert(record('us_a', 'user', 't1'));
        throw new Error('外层决定放弃');
      }),
    );
    assert.equal(store.get('us_a'), null, '跟着外层事务一起回滚了');
  });

  it('直接用新的 Db 也可以', (t) => {
    const rig = rigTerminal(t);
    const db: Db = rig.openDb();
    const store = new TerminalStore(db);
    store.upsert(record('us_a', 'user', 't1'));
    assert.equal(store.get('us_a')?.id, 'us_a');
  });
});
