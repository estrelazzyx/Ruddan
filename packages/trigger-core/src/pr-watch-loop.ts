/**
 * PR 监视的轮询循环（FR-GIT-05、G-14；WF-05）。
 *
 * `PrWatcher` 只管「比较快照、决定唤不唤醒」。这里管「按节奏去读 PR」：
 * - 定时器由调用方注入，与 Scheduler 一样；也可以不用定时器，自己按节奏调 tick。
 * - 读 PR 的函数由调用方注入（服务端就是 readPr）。连续读失败到上限就停掉这个线程的轮询并回调一次，
 *   不没完没了地重试；要重新开始得由人来复位。上限可配。
 * - PR 被合并或关闭之后不再轮询；止损期间（等人复位）不白读。
 * - 唤醒之后往线程里发什么、线程状态怎么变，都归调用方（onWake）。
 *
 * 状态在内存里，重启后清空。
 */
import type { PullRequest } from '@marina/contracts';
import { PrWatchError, PrWatcher } from './pr-watch.ts';
import type { WakeUp, WatchActor } from './pr-watch.ts';
import { snapshotFromPullRequest } from './pr-source.ts';
import type { SnapshotOptions } from './pr-source.ts';

/** 连续读失败多少次就停。标杆产品要读失败 8 次才停，被用户抱怨；这里默认也是 8，但可配。 */
export const DEFAULT_MAX_READ_FAILURES = 8;
export const DEFAULT_POLL_MS = 60_000;

export interface PrWatchEntry {
  threadId: string;
  /** 最近一次读到的 PR。再读的时候只用到它的地址与编号。 */
  pr: PullRequest;
  /** 连续读失败了几次。 */
  failures: number;
  /** 读失败到了上限，已经停下，等人复位。 */
  stalled: boolean;
}

export interface PrWatchStall {
  threadId: string;
  pr: PullRequest;
  failures: number;
  error: unknown;
}

export interface PrWatchTick {
  /** 这一轮读了几个 PR。 */
  polled: number;
  /** 这一轮唤醒了几次。 */
  woke: number;
  /** 这一轮因为读失败到了上限而停下的线程。 */
  stalled: string[];
  /** 这一轮发现 PR 已经合并或关闭、不再监视的线程。 */
  closed: string[];
}

export interface PrWatchLoopOptions {
  watcher: PrWatcher;
  /** 取一个 PR 的最新状态；读不了就抛错。 */
  fetchPr: (pr: PullRequest) => Promise<PullRequest>;
  /** 有该唤醒的了。 */
  onWake: (wake: WakeUp, pr: PullRequest) => void | Promise<void>;
  /** 连续读失败到了上限、这个线程不再轮询时调用一次。 */
  onStalled?: (stall: PrWatchStall) => void;
  /** PR 被合并或关闭、不再需要监视时调用一次。 */
  onClosed?: (closed: { threadId: string; pr: PullRequest }) => void;
  /** 用 start() 定时轮询时，tick 里冒出来的错误交给它；没给就不报。自己调 tick() 的，错误直接从 tick 抛出。 */
  onError?: (error: unknown) => void;
  /** 连续读失败多少次就停，默认 8。 */
  maxReadFailures?: number;
  /** 这些账号发的评论不算新评论（机器人自己、智能体自己）。 */
  ignoreCommentAuthors?: readonly string[];
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class PrWatchLoop {
  private readonly options: PrWatchLoopOptions & { maxReadFailures: number; source: SnapshotOptions };
  private readonly entries = new Map<string, PrWatchEntry>();
  private readonly setTimer: (fn: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private timer: unknown = null;
  private running = false;
  private inFlight = false;

  constructor(options: PrWatchLoopOptions) {
    const maxReadFailures = options.maxReadFailures ?? DEFAULT_MAX_READ_FAILURES;
    if (!Number.isInteger(maxReadFailures) || maxReadFailures < 1) throw new TypeError('读失败的上限必须是正整数');
    this.options = { ...options, maxReadFailures, source: { ignoreCommentAuthors: options.ignoreCommentAuthors } };
    this.setTimer = options.setTimer ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /** 开始监视一个线程的 PR。PR 还没同步过（没有快照）的先去同步，再来登记。 */
  watch(input: { threadId: string; isSubagent: boolean; pr: PullRequest }): void {
    const snapshot = snapshotFromPullRequest(input.pr, this.options.source);
    if (snapshot === null) throw new PrWatchError('no-snapshot', '这个 PR 还没有同步过，先同步一次再开始监视');
    this.options.watcher.watch({ threadId: input.threadId, isSubagent: input.isSubagent, snapshot });
    this.entries.set(input.threadId, { threadId: input.threadId, pr: input.pr, failures: 0, stalled: false });
  }

  unwatch(threadId: string): boolean {
    this.options.watcher.unwatch(threadId);
    return this.entries.delete(threadId);
  }

  isWatched(threadId: string): boolean {
    return this.entries.has(threadId);
  }

  entriesList(): PrWatchEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  /** 轮询一遍：逐个读 PR、交给监视器比较、把该唤醒的交给 onWake。 */
  async tick(): Promise<PrWatchTick> {
    const result: PrWatchTick = { polled: 0, woke: 0, stalled: [], closed: [] };
    for (const [threadId, entry] of [...this.entries]) {
      // 读失败停下、或者已经止损在等人复位的，不白读。
      if (entry.stalled || this.options.watcher.isTripped(threadId)) continue;
      let fresh: PullRequest;
      try {
        fresh = await this.options.fetchPr(entry.pr);
      } catch (error) {
        entry.failures += 1;
        if (entry.failures >= this.options.maxReadFailures) {
          entry.stalled = true;
          result.stalled.push(threadId);
          this.options.onStalled?.({ threadId, pr: entry.pr, failures: entry.failures, error });
        }
        continue;
      }
      entry.failures = 0;
      entry.pr = fresh;
      result.polled += 1;
      if (fresh.state !== 'open') {
        this.options.watcher.unwatch(threadId);
        this.entries.delete(threadId);
        result.closed.push(threadId);
        this.options.onClosed?.({ threadId, pr: fresh });
        continue;
      }
      const snapshot = snapshotFromPullRequest(fresh, this.options.source);
      if (snapshot === null) continue;
      for (const wake of this.options.watcher.poll(threadId, snapshot)) {
        result.woke += 1;
        await this.options.onWake(wake, fresh);
      }
    }
    return result;
  }

  /** 读失败停下或止损之后，由人复位，下一轮继续轮询。 */
  retry(threadId: string, actor: WatchActor): void {
    this.options.watcher.reset(threadId, actor);
    const entry = this.entries.get(threadId);
    if (entry !== undefined) {
      entry.stalled = false;
      entry.failures = 0;
    }
  }

  /** 定时轮询，直到 stop。上一轮没跑完就跳过这一次，两轮不会交错。 */
  start(intervalMs: number = DEFAULT_POLL_MS): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError('轮询间隔必须是正数');
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      // stop 之后残留的那一次到点不再起作用。
      if (!this.running) return;
      this.timer = this.setTimer(loop, intervalMs);
      if (this.inFlight) return;
      this.inFlight = true;
      this.tick().then(
        () => {
          this.inFlight = false;
        },
        (error: unknown) => {
          this.inFlight = false;
          try {
            this.options.onError?.(error);
          } catch {
            // 处理器自己出了错，不让它把进程带崩。
          }
        },
      );
    };
    loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
}
