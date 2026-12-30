/**
 * 本机通知的规则（FR-NTF-01、06、09）。运行：node --test apps/web/src/features/notifications/
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  inQuietHours,
  mergeNotice,
  MERGE_WINDOW_MS,
  notificationKindOf,
  shouldNotify,
  targetOf,
  type NotifyPolicy,
} from './policy.ts';

/** 本地时间的 2026-12-13 某一刻。 */
const at = (hour: number, minute = 0): Date => new Date(2026, 11, 13, hour, minute);

const policy = (patch: Partial<NotifyPolicy> = {}): NotifyPolicy => ({
  enabled: true,
  kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
  privacyMode: false,
  quietHours: { enabled: false, start: '22:00', end: '08:00' },
  ...patch,
});

describe('哪类待办发哪类通知', () => {
  it('审批、提问、失败各归各的；待审查与就绪都算“线程就绪”', () => {
    assert.equal(notificationKindOf('approval'), 'approval');
    assert.equal(notificationKindOf('question'), 'question');
    assert.equal(notificationKindOf('failed'), 'failed');
    assert.equal(notificationKindOf('review'), 'ready');
    assert.equal(notificationKindOf('waiting'), 'ready');
  });
});

describe('免打扰时段（FR-NTF-06）', () => {
  const overnight = { enabled: true, start: '22:00', end: '08:00' };

  it('跨过午夜的时段：两头都算在里面，到点就结束', () => {
    assert.equal(inQuietHours(overnight, at(23)), true);
    assert.equal(inQuietHours(overnight, at(0, 30)), true);
    assert.equal(inQuietHours(overnight, at(7, 59)), true);
    assert.equal(inQuietHours(overnight, at(8)), false);
    assert.equal(inQuietHours(overnight, at(21, 59)), false);
    assert.equal(inQuietHours(overnight, at(22)), true);
  });

  it('不跨午夜的时段', () => {
    const nap = { enabled: true, start: '12:30', end: '13:00' };
    assert.equal(inQuietHours(nap, at(12, 30)), true);
    assert.equal(inQuietHours(nap, at(12, 59)), true);
    assert.equal(inQuietHours(nap, at(13)), false);
    assert.equal(inQuietHours(nap, at(12, 29)), false);
  });

  it('关掉了，或者起止相同（空时段），就不打扰', () => {
    assert.equal(inQuietHours({ enabled: false, start: '22:00', end: '08:00' }, at(23)), false);
    assert.equal(inQuietHours({ enabled: true, start: '22:00', end: '22:00' }, at(22)), false);
  });
});

describe('按类型开关（FR-NTF-01）', () => {
  it('总开关关了就都不发', () => {
    assert.equal(shouldNotify(policy({ enabled: false }), 'approval', at(10)), false);
  });

  it('某一类关了只影响它自己', () => {
    const quiet = policy({ kinds: { approval: true, question: false, ready: false, failed: true, quota: false } });
    assert.equal(shouldNotify(quiet, 'approval', at(10)), true);
    assert.equal(shouldNotify(quiet, 'failed', at(10)), true);
    assert.equal(shouldNotify(quiet, 'question', at(10)), false);
    assert.equal(shouldNotify(quiet, 'ready', at(10)), false);
  });

  it('免打扰时段里连审批也不发（它仍然记在收件箱里）', () => {
    const quiet = policy({ quietHours: { enabled: true, start: '22:00', end: '08:00' } });
    assert.equal(shouldNotify(quiet, 'approval', at(23)), false);
    assert.equal(shouldNotify(quiet, 'approval', at(9)), true);
  });
});

describe('一分钟内同类合并（FR-NTF-09）', () => {
  it('第一件事另发一条', () => {
    const decision = mergeNotice({}, 'ready', 1_000);
    assert.equal(decision.fresh, true);
    assert.equal(decision.count, 1);
    assert.deepEqual(decision.state, { ready: { count: 1, shownAt: 1_000 } });
  });

  it('一分钟之内的并进已有的一条，条数往上加，起点不变', () => {
    const first = mergeNotice({}, 'ready', 1_000).state;
    const second = mergeNotice(first, 'ready', 1_000 + 20_000);
    assert.equal(second.fresh, false);
    assert.equal(second.count, 2);
    const third = mergeNotice(second.state, 'ready', 1_000 + 50_000);
    assert.equal(third.fresh, false);
    assert.equal(third.count, 3);
    assert.deepEqual(third.state.ready, { count: 3, shownAt: 1_000 });
  });

  it('窗口从上一次“另发”算起：合并进来的不会把窗口一直往后拖', () => {
    const merged = mergeNotice(mergeNotice({}, 'ready', 0).state, 'ready', 50_000).state;
    const late = mergeNotice(merged, 'ready', MERGE_WINDOW_MS);
    assert.equal(late.fresh, true);
    assert.equal(late.count, 1);
    assert.deepEqual(late.state.ready, { count: 1, shownAt: MERGE_WINDOW_MS });
  });

  it('差一毫秒还在窗口里', () => {
    const first = mergeNotice({}, 'ready', 0).state;
    assert.equal(mergeNotice(first, 'ready', MERGE_WINDOW_MS - 1).fresh, false);
  });

  it('各类之间互不影响', () => {
    const first = mergeNotice({}, 'approval', 0).state;
    const other = mergeNotice(first, 'question', 1);
    assert.equal(other.fresh, true);
    assert.deepEqual(other.state.approval, { count: 1, shownAt: 0 });
    assert.deepEqual(other.state.question, { count: 1, shownAt: 1 });
  });

  it('时钟往回走了（系统对时）就当是新的一条', () => {
    const first = mergeNotice({}, 'ready', 5_000).state;
    const earlier = mergeNotice(first, 'ready', 4_000);
    assert.equal(earlier.fresh, true);
    assert.deepEqual(earlier.state.ready, { count: 1, shownAt: 4_000 });
  });

  it('不改动传进来的状态', () => {
    const first = mergeNotice({}, 'ready', 0).state;
    const snapshot = JSON.stringify(first);
    mergeNotice(first, 'ready', 1);
    assert.equal(JSON.stringify(first), snapshot);
  });
});

describe('点开通知去哪儿', () => {
  it('待办所在的线程；要审查的去审查页', () => {
    assert.equal(targetOf({ kind: 'approval', threadId: 't-1' }), '/threads/t-1');
    assert.equal(targetOf({ kind: 'question', threadId: 't-1' }), '/threads/t-1');
    assert.equal(targetOf({ kind: 'failed', threadId: 't-1' }), '/threads/t-1');
    assert.equal(targetOf({ kind: 'review', threadId: 't-1' }), '/review/t-1');
  });
});
