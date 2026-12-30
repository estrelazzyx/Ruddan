import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import { CompletionGate } from './completion.ts';
import { WakeManager } from './waiting.ts';
import type { Escalation, Wake } from './waiting.ts';

const TIMEOUT = 1000;

/** 一套带手动时钟和手动计时器的唤醒管理器。 */
function harness(options: { escalate?: (escalation: Escalation) => string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'marina-wake-'));
  const file = join(dir, 'marina.db');
  let db = new Db(file);
  let now = 1_000_000;
  const escalations: Escalation[] = [];
  const wakes: Wake[] = [];
  const timers = new Map<number, () => void>();
  const deps = {
    now: () => now,
    unboundTimeoutMs: TIMEOUT,
    escalate: (escalation: Escalation): string | null => {
      escalations.push(escalation);
      return options.escalate === undefined ? `inbox-${escalations.length}` : options.escalate(escalation);
    },
    onWake: (wake: Wake): void => {
      wakes.push(wake);
    },
    setTimer: (callback: () => void, delayMs: number): (() => void) => {
      const at = now + delayMs;
      timers.set(at, callback);
      return () => {
        timers.delete(at);
      };
    },
  };
  let manager = new WakeManager({ db, ...deps });
  return {
    manager: () => manager,
    escalations,
    wakes,
    /** 下一个到点的时间；没有排着的事时为 null。 */
    nextTimer: (): number | null => (timers.size === 0 ? null : Math.min(...timers.keys())),
    advance: (ms: number): void => {
      now += ms;
    },
    /** 模拟服务重启：关掉数据库，在同一个文件上再起一套。 */
    restart: (): WakeManager => {
      db.close();
      db = new Db(file);
      manager = new WakeManager({ db, ...deps });
      return manager;
    },
    close: (): void => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const external = (description: string): WakeSourceLike => ({ kind: 'external', description });
type WakeSourceLike = { kind: 'external'; description: string };

describe('WakeManager：等待必须绑定唤醒源（FR-INB-10）', () => {
  it('没有唤醒源的等待超时后升级为待办，而且只升级一次', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    const record = manager.beginWaiting('t1', { reason: 'approval' });
    assert.equal(record.source, null);
    assert.equal(record.escalateAt, 1_000_000 + TIMEOUT);
    assert.equal(h.nextTimer(), 1_000_000 + TIMEOUT, '到期的事会自动排上计时器');

    h.advance(TIMEOUT - 1);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] });

    h.advance(1);
    const { escalated } = manager.tick();
    assert.equal(escalated.length, 1);
    assert.deepEqual(h.escalations, [{ threadId: 't1', reason: 'approval', since: 1_000_000, waitedMs: TIMEOUT }]);
    assert.equal(manager.waiting('t1')?.escalationId, 'inbox-1');

    h.advance(5000);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] }, '同一件事不重复出现在待办里');
    assert.equal(h.escalations.length, 1);
    assert.equal(h.nextTimer(), null, '升级之后就没有排着的事了');
  });

  it('到期前绑上唤醒源就不会升级；已经升级过的，唤醒时带上待办标识', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();

    manager.beginWaiting('t1', { reason: 'question' });
    h.advance(500);
    manager.bindSource('t1', external('ci-result'));
    assert.equal(manager.waiting('t1')?.escalateAt, null);
    assert.equal(h.nextTimer(), null);
    h.advance(10 * TIMEOUT);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] });
    assert.equal(h.escalations.length, 0);

    manager.beginWaiting('t2', { reason: 'question' });
    h.advance(TIMEOUT);
    manager.tick();
    h.advance(200);
    manager.bindSource('t2', external('ci-result'));
    assert.equal(manager.waiting('t2')?.escalationId, 'inbox-1', '补上唤醒源不会抹掉已经升级的待办');
    const wake = manager.wake('t2');
    assert.equal(wake?.escalationId, 'inbox-1');
    assert.equal(wake?.cause, 'external');
    assert.equal(manager.waiting('t2'), null);
    assert.equal(manager.wake('t2'), null, '同一段等待只唤醒一次');
    assert.equal(h.wakes.length, 1);
  });

  it('重复登记不会把升级期限往后推', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t1', { reason: 'approval' });
    h.advance(600);
    manager.beginWaiting('t1', { reason: 'question' });
    assert.equal(manager.waiting('t1')?.since, 1_000_000);
    assert.equal(manager.waiting('t1')?.escalateAt, 1_000_000 + TIMEOUT);
    assert.equal(manager.waiting('t1')?.reason, 'question');
    assert.deepEqual(manager.unbound().map((record) => record.threadId), ['t1']);
  });

  it('编排器这次不收升级时，过一阵再提醒，不在每次处理时反复喊', (t) => {
    let calls = 0;
    const h = harness({
      escalate: () => {
        calls += 1;
        return calls === 1 ? null : 'inbox-late';
      },
    });
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t1', { reason: 'approval' });
    h.advance(TIMEOUT);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] }, '这次没被收下');
    assert.equal(manager.waiting('t1')?.escalatedAt, null);
    assert.equal(manager.waiting('t1')?.escalationId, null);
    h.advance(1);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] }, '还没到下一次提醒的时间');
    assert.equal(h.escalations.length, 1, '没到时间就不反复喊');
    h.advance(TIMEOUT);
    assert.equal(manager.tick().escalated.length, 1);
    assert.equal(h.escalations.length, 2);
    assert.equal(h.escalations[1]?.waitedMs, 2 * TIMEOUT + 1);
    assert.equal(manager.waiting('t1')?.escalationId, 'inbox-late');
  });

  it('定时唤醒源：时间一到唤醒一次', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t1', { reason: 'poll-ci', source: { kind: 'timer', dueAt: 1_000_000 + 300 } });
    assert.equal(manager.waiting('t1')?.escalateAt, null, '有唤醒源的等待没有升级期限');
    assert.equal(h.nextTimer(), 1_000_000 + 300);

    h.advance(299);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] });
    h.advance(1);
    const { woken } = manager.tick();
    assert.equal(woken.length, 1);
    assert.equal(woken[0]?.cause, 'timer');
    assert.deepEqual(woken[0]?.source, { kind: 'timer', dueAt: 1_000_000 + 300 });
    assert.equal(h.wakes[0]?.threadId, 't1');
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] });
    assert.equal(manager.isWaiting('t1'), false);
  });

  it('等另一个线程：对方完成后只唤醒一次；没人等的线程完成时不产生唤醒', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t1', { reason: 'delegated', source: { kind: 'thread', threadId: 't0' } });
    manager.beginWaiting('t2', { reason: 'delegated', source: { kind: 'thread', threadId: 't0' } });

    const report = manager.noteTurnEnd('t0');
    assert.equal(report.completed, true);
    assert.deepEqual(
      report.woken.map((wake) => [wake.threadId, wake.cause]),
      [
        ['t1', 'thread-completed'],
        ['t2', 'thread-completed'],
      ],
    );
    assert.equal(manager.listWaiting().length, 0);
    assert.deepEqual(manager.noteTurnEnd('t0').woken, []);
    assert.deepEqual(manager.noteTurnEnd('nobody-waits-for-me').woken, []);
    assert.deepEqual(h.wakes.map((wake) => wake.threadId), ['t1', 't2']);
  });

  it('等的线程归档或失败后，别再等下去', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t1', { reason: 'delegated', source: { kind: 'thread', threadId: 't0' } });
    manager.beginWaiting('t0', { reason: 'approval' });
    const woken = manager.noteThreadGone('t0');
    assert.equal(woken[0]?.cause, 'thread-gone');
    assert.equal(manager.listWaiting().length, 0, '它自己的等待也一并收走');
  });

  it('服务重启后清掉等待记录，交给编排器把线程标成已恢复', (t) => {
    const h = harness();
    t.after(h.close);
    h.manager().beginWaiting('t1', { reason: 'approval' });
    h.manager().beginWaiting('t2', { reason: 'question' });
    h.manager().noteBlockers('t3', [{ kind: 'pullRequest', id: 'pr-1' }]);
    h.manager().noteTurnEnd('t3');

    const restarted = h.restart();
    assert.deepEqual(
      restarted.listWaiting().map((record) => record.threadId),
      ['t1', 't2', 't3'],
      '等待记录是落库的，重启后读得出来',
    );
    assert.deepEqual([...restarted.recover()].sort(), ['t1', 't2', 't3']);
    assert.equal(restarted.listWaiting().length, 0);
  });
});

describe('完成门：仍有未关闭 PR 或运行中子智能体时不得标记为完成（FR-INB-10）', () => {
  it('有未关闭的 PR：回合结束不算完成，等着它的线程不被唤醒；PR 关闭后才完成', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t-reviewer', { reason: 'delegated', source: { kind: 'thread', threadId: 't1' } });
    manager.noteBlockers('t1', [{ kind: 'pullRequest', id: 'pr-9' }]);

    const report = manager.noteTurnEnd('t1');
    assert.equal(report.completed, false);
    assert.deepEqual(report.blockers, [{ kind: 'pullRequest', id: 'pr-9' }]);
    assert.deepEqual(report.woken, [], '不误判完成：依赖它的线程还在等');
    const wait = manager.waiting('t1');
    assert.equal(wait?.reason, 'pr-open');
    assert.deepEqual(wait?.source, { kind: 'external', description: '1 个未关闭的 PR' });
    assert.equal(wait?.escalateAt, null, '这是一段有唤醒源的等待，不会超时升级');
    h.advance(100 * TIMEOUT);
    assert.deepEqual(manager.tick(), { woken: [], escalated: [] });

    manager.noteBlockerCleared('t1', 'pullRequest', 'pr-9');
    assert.deepEqual(
      h.wakes.map((wake) => [wake.threadId, wake.cause]),
      [['t-reviewer', 'thread-completed']],
    );
    assert.equal(manager.waiting('t1'), null, '阻塞清完，它自己的等待也结束');
    assert.deepEqual(manager.noteBlockerCleared('t1', 'pullRequest', 'pr-9'), [], '只完成一次');
  });

  it('有运行中的子智能体时不算完成；每个都结束了才算', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t-parent', { reason: 'delegated', source: { kind: 'thread', threadId: 't1' } });
    manager.noteBlockers('t1', [
      { kind: 'subAgent', id: 'a1' },
      { kind: 'subAgent', id: 'a2' },
    ]);
    assert.equal(manager.noteTurnEnd('t1').completed, false);
    assert.equal(manager.waiting('t1')?.reason, 'sub-agents');
    assert.deepEqual(manager.noteBlockerCleared('t1', 'subAgent', 'a1'), []);
    assert.equal(manager.waiting('t1')?.reason, 'sub-agents');
    assert.equal(h.wakes.length, 0);
    assert.equal(manager.noteBlockerCleared('t1', 'subAgent', 'a2').length, 1);
    assert.equal(manager.waiting('t1'), null);
  });

  it('PR 和子智能体都有时，两个都清完才算完成', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.noteBlockers('t1', [
      { kind: 'pullRequest', id: 'pr-1' },
      { kind: 'subAgent', id: 'a1' },
    ]);
    const report = manager.noteTurnEnd('t1');
    assert.equal(report.completed, false);
    const source = manager.waiting('t1')?.source;
    assert.equal(source?.kind === 'external' ? source.description : null, '1 个未关闭的 PR、1 个运行中的子智能体');
    assert.deepEqual(manager.noteBlockers('t1', [{ kind: 'subAgent', id: 'a1' }]), []);
    assert.equal(manager.waiting('t1')?.reason, 'sub-agents');
    assert.equal(manager.noteBlockers('t1', []).length, 0, '没人等着它，但确实完成了');
    assert.equal(manager.waiting('t1'), null);
  });

  it('悬着的完成会被新回合作废：线程又开始干活后，阻塞清空也不算完成', (t) => {
    const h = harness();
    t.after(h.close);
    const manager = h.manager();
    manager.beginWaiting('t2', { reason: 'delegated', source: { kind: 'thread', threadId: 't1' } });
    manager.noteBlockers('t1', [{ kind: 'pullRequest', id: 'pr-1' }]);
    assert.equal(manager.noteTurnEnd('t1').completed, false);

    manager.noteTurnStart('t1');
    assert.equal(manager.waiting('t1'), null, '开始干活，它自己的等待结束');
    assert.deepEqual(manager.noteBlockerCleared('t1', 'pullRequest', 'pr-1'), [], '中间开始过新回合，这次不算完成');
    assert.equal(manager.isWaiting('t2'), true, 't2 还在等 t1 真正完成');
  });

  it('CompletionGate：没有阻塞的线程回合一结束就完成；未知的阻塞解除不产生完成', () => {
    const gate = new CompletionGate();
    assert.deepEqual(gate.onTurnEnd('t1'), { completed: true });
    assert.equal(gate.onBlockerCleared('t1', { kind: 'pullRequest', id: 'pr-x' }), false);
    assert.deepEqual(gate.blockersOf('t1'), []);
  });
});
