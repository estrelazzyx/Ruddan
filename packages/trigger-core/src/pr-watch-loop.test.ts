import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrCheck, PullRequest } from '@marina/contracts';
import { DEFAULT_MAX_READ_FAILURES, DEFAULT_POLL_MS, PrWatchLoop } from './pr-watch-loop.ts';
import type { PrWatchLoopOptions } from './pr-watch-loop.ts';
import { PrWatchError, PrWatcher } from './pr-watch.ts';
import type { WakeUp, WatchPolicy } from './pr-watch.ts';

type Step = PullRequest | Error | ((saved: PullRequest) => PullRequest | Promise<PullRequest>);

function pr(number: string, patch: Partial<PullRequest> = {}, checks: PrCheck[] = []): PullRequest {
  return {
    id: number,
    url: `https://github.com/acme/shop/pull/${number}`,
    title: 'PR',
    state: 'open',
    checks: 'pending',
    hasConflicts: false,
    ...patch,
    snapshot: { id: `snap-${number}`, at: 1, head: 'a'.repeat(40), checks, comments: [], incomplete: [] },
  };
}

const failing: PrCheck = { name: 'ci', status: 'failed', summary: 'exit 1' };
const HUMAN = { kind: 'human', deviceId: 'phone-1' } as const;

/** 再读一次得到的 PR：换一份快照。 */
const fresh = (checks: PrCheck[], state: PullRequest['state'] = 'open') => (saved: PullRequest): PullRequest => ({
  ...saved,
  state,
  snapshot: { id: 'fresh', at: 2, head: 'a'.repeat(40), checks, comments: [], incomplete: [] },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function harness(steps: Record<string, Step[]> = {}, policy: WatchPolicy = { aggregateMs: 0 }, maxReadFailures?: number) {
  const wakes: { threadId: string; kinds: string[]; pr: string }[] = [];
  const stalls: { threadId: string; failures: number }[] = [];
  const closed: string[] = [];
  const fetches: string[] = [];
  const watcher = new PrWatcher({ now: () => 0, policy });
  const loop = new PrWatchLoop({
    watcher,
    maxReadFailures,
    fetchPr: async (saved) => {
      const step = (steps[saved.id] ?? []).shift();
      fetches.push(saved.id);
      if (step === undefined) return saved;
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step(saved) : step;
    },
    onWake: (wake: WakeUp, latest) => {
      wakes.push({ threadId: wake.threadId, kinds: wake.events.map((event) => event.kind), pr: latest.snapshot?.id ?? '' });
    },
    onStalled: (stall) => {
      stalls.push({ threadId: stall.threadId, failures: stall.failures });
    },
    onClosed: (entry) => {
      closed.push(entry.threadId);
    },
  });
  return { loop, watcher, wakes, stalls, closed, fetches };
}

const entry = (loop: PrWatchLoop, threadId: string) => loop.entriesList().find((item) => item.threadId === threadId);
const NONE = { polled: 0, woke: 0, stalled: [], closed: [] };

test('FR-GIT-05 轮询循环：读 PR、交给监视器比较、把该唤醒的交出去', async () => {
  const { loop, watcher, wakes, fetches } = harness({ 7: [pr('7', {}, [failing])], 9: [pr('9')] });
  loop.watch({ threadId: 't1', isSubagent: false, pr: pr('7') });
  loop.watch({ threadId: 't2', isSubagent: false, pr: pr('9') });
  assert.equal(loop.isWatched('t1'), true);
  assert.deepEqual(await loop.tick(), { polled: 2, woke: 1, stalled: [], closed: [] });
  assert.deepEqual(fetches, ['7', '9']);
  assert.deepEqual(wakes, [{ threadId: 't1', kinds: ['checks.failed'], pr: 'snap-7' }]);
  // 最近一次读到的 PR 留下了，下一轮再去读它。
  assert.equal(entry(loop, 't1')?.pr.snapshot?.id, 'snap-7');
  assert.equal(loop.unwatch('t1'), true);
  assert.equal(loop.unwatch('t1'), false);
  assert.equal(watcher.isWatched('t1'), false);
  assert.equal(watcher.isWatched('t2'), true);
  // 取消监视之后不再读它。
  fetches.length = 0;
  await loop.tick();
  assert.deepEqual(fetches, ['9']);
});

test('FR-GIT-05 G-14 WF-05 连续读失败到上限就停，只回调一次；复位要人来做', async () => {
  const offline = new Error('网络不通');
  const { loop, stalls, fetches } = harness({ 7: [offline, offline, offline, fresh([failing])] }, { aggregateMs: 0 }, 3);
  loop.watch({ threadId: 't', isSubagent: false, pr: pr('7') });
  assert.deepEqual(await loop.tick(), NONE);
  assert.deepEqual(await loop.tick(), NONE);
  assert.equal(entry(loop, 't')?.failures, 2);
  assert.deepEqual(await loop.tick(), { ...NONE, stalled: ['t'] });
  assert.deepEqual(stalls, [{ threadId: 't', failures: 3 }]);
  assert.equal(entry(loop, 't')?.stalled, true);
  // 停下之后不再读，也不再回调。
  assert.deepEqual(await loop.tick(), NONE);
  assert.deepEqual(stalls, [{ threadId: 't', failures: 3 }]);
  assert.deepEqual(fetches, ['7', '7', '7']);

  assert.throws(
    () => loop.retry('t', { kind: 'automation', name: 'bot' }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'needs-human',
  );
  loop.retry('t', HUMAN);
  assert.equal(entry(loop, 't')?.stalled, false);
  assert.deepEqual(await loop.tick(), { ...NONE, polled: 1, woke: 1 });
  assert.equal(fetches.length, 4);
  assert.equal(DEFAULT_MAX_READ_FAILURES, 8);
});

test('FR-GIT-05 读成功一次，连续失败的计数就清零；PR 合并或关闭之后不再轮询', async () => {
  const { loop, closed, fetches } = harness({
    7: [new Error('x'), pr('7'), new Error('x'), fresh([], 'merged')],
    9: [fresh([], 'closed')],
  });
  loop.watch({ threadId: 't', isSubagent: false, pr: pr('7') });
  loop.watch({ threadId: 'u', isSubagent: false, pr: pr('9') });
  // t 读失败、u 一读发现已经关闭：读到的那个算一次轮询。
  assert.deepEqual(await loop.tick(), { ...NONE, polled: 1, closed: ['u'] });
  await loop.tick();
  assert.equal(entry(loop, 't')?.failures, 0);
  await loop.tick();
  assert.equal(entry(loop, 't')?.failures, 1);
  assert.deepEqual(await loop.tick(), { ...NONE, polled: 1, closed: ['t'] });
  assert.deepEqual(closed, ['u', 't']);
  assert.equal(loop.isWatched('t'), false);
  assert.equal(loop.isWatched('u'), false);
  fetches.length = 0;
  assert.deepEqual(await loop.tick(), NONE);
  assert.deepEqual(fetches, []);
});

test('FR-GIT-05 G-14 止损期间不白读；人复位之后继续', async () => {
  const { loop, watcher, fetches } = harness(
    { 7: [fresh([failing]), fresh([failing, { name: 'e2e', status: 'failed', summary: '' }]), fresh([failing]), fresh([failing, { name: 'a11y', status: 'failed', summary: '' }])] },
    { aggregateMs: 0, maxWakesPerWindow: 1, windowMs: 60_000 },
  );
  loop.watch({ threadId: 't', isSubagent: false, pr: pr('7') });
  assert.deepEqual(await loop.tick(), { ...NONE, polled: 1, woke: 1 });
  assert.equal(watcher.state('t')?.tripped, false);
  // 窗口内已经唤醒过一次：再来的事件触发止损，只发一条摘要。
  const tripped = await loop.tick();
  assert.equal(tripped.woke, 1);
  assert.equal(watcher.state('t')?.tripped, true);
  assert.equal(watcher.isTripped('t'), true);
  // 止损之后不再读。
  assert.deepEqual(await loop.tick(), NONE);
  assert.deepEqual(fetches, ['7', '7']);
  loop.retry('t', HUMAN);
  await loop.tick();
  assert.equal(fetches.length, 3);
  assert.equal(watcher.state('t')?.tripped, false);
});

test('FR-GIT-05 还没同步过的 PR 不能开始监视；子智能体不能监视；参数不合法直接报错', () => {
  const { loop } = harness();
  const noSnapshot: PullRequest = { ...pr('7'), snapshot: undefined };
  assert.throws(
    () => loop.watch({ threadId: 't', isSubagent: false, pr: noSnapshot }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'no-snapshot',
  );
  assert.throws(
    () => loop.watch({ threadId: 'child', isSubagent: true, pr: pr('7') }),
    (error: unknown) => error instanceof PrWatchError && error.code === 'subagent',
  );
  assert.equal(loop.isWatched('t'), false);
  assert.equal(loop.isWatched('child'), false);
  assert.throws(
    () => new PrWatchLoop({ watcher: new PrWatcher(), fetchPr: async (saved) => saved, onWake: () => {}, maxReadFailures: 0 }),
    TypeError,
  );
  assert.throws(() => loop.start(0), TypeError);
});

test('FR-GIT-05 定时轮询：上一轮没跑完就跳过这一次；stop 之后不再轮询', async () => {
  const pending: { resolve: (value: PullRequest) => void }[] = [];
  let reads = 0;
  const timers: { fn: () => void; delay: number }[] = [];
  const cleared: unknown[] = [];
  const loop = new PrWatchLoop({
    watcher: new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } }),
    fetchPr: () => {
      reads += 1;
      const wait = deferred<PullRequest>();
      pending.push(wait);
      return wait.promise;
    },
    onWake: () => {},
    setTimer: (fn, delayMs) => {
      timers.push({ fn, delay: delayMs });
      return timers.length;
    },
    clearTimer: (handle) => {
      cleared.push(handle);
    },
  });
  loop.watch({ threadId: 't', isSubagent: false, pr: pr('7') });
  loop.start(5_000);
  // start 的同时就轮询一次。
  assert.equal(reads, 1);
  assert.equal(timers[0]?.delay, 5_000);
  assert.equal(DEFAULT_POLL_MS, 60_000);
  // 这一次还没读完，定时器又到点了：跳过，两轮不会交错。
  timers[0]?.fn();
  assert.equal(reads, 1);
  pending[0]?.resolve(pr('7'));
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  // 读完之后，下一次到点接着轮询。
  timers[1]?.fn();
  assert.equal(reads, 2);
  pending[1]?.resolve(pr('7'));
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  // 重复 start 不会起第二个循环。
  loop.start(5_000);
  assert.equal(timers.length, 3);
  loop.stop();
  assert.deepEqual(cleared, [3]);
  timers[2]?.fn();
  assert.equal(reads, 2);
});

test('FR-GIT-05 onWake 抛错：自己调 tick 时错误抛给调用方；定时轮询时交给 onError，循环不停', async () => {
  const broken: Pick<PrWatchLoopOptions, 'onWake' | 'onError'> = {
    onWake: () => {
      throw new Error('线程已经不在了');
    },
  };
  let reads = 0;
  const read = async (saved: PullRequest): Promise<PullRequest> => {
    reads += 1;
    return fresh([{ ...failing, name: `check-${reads}` }])(saved);
  };
  const manual = new PrWatchLoop({ ...broken, watcher: new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } }), fetchPr: read });
  manual.watch({ threadId: 't', isSubagent: false, pr: pr('7') });
  await assert.rejects(manual.tick(), /线程已经不在了/);
  assert.equal(reads, 1);

  const errors: unknown[] = [];
  let fired: (() => void) | undefined;
  const timed = new PrWatchLoop({
    ...broken,
    onError: (error) => {
      errors.push(error);
    },
    watcher: new PrWatcher({ now: () => 0, policy: { aggregateMs: 0 } }),
    fetchPr: read,
    setTimer: (fn) => {
      fired = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  timed.watch({ threadId: 'u', isSubagent: false, pr: pr('7') });
  timed.start();
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /线程已经不在了/);
  // 循环还在：下一次到点还会轮询。
  fired?.();
  assert.equal(reads, 3);
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  assert.equal(errors.length, 2);
});
