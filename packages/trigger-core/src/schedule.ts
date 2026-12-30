/**
 * 调度（FR-ORG-05）：按间隔或 cron 运行一条提示词；错过运行的补跑策略与预检超时可配。
 *
 * 时钟、定时器、存储、预检都由调用方注入。这里不做任何网络或进程操作：到期的运行只是交给 onDue。
 * 「上次运行到哪」在派发之前就记下，所以中途崩溃最多让同一次运行重做，不会跳过，也不会重复；
 * 每次运行有固定的 runId，下游拿它幂等。
 */
import { nextRun, parseCron } from './cron.ts';

export type MisfirePolicy =
  /** 错过的直接丢弃，只运行「还来得及」的那一次。 */
  | 'skip'
  /** 错过的合并成一次补跑。 */
  | 'runOnce'
  /** 逐个补跑，但有上限。 */
  | 'catchUp';

export interface Schedule {
  id: string;
  prompt: string;
  /** 跑在哪个环境上。必须显式指定，没有「默认本机」的回落（FR-ORG-08）。 */
  environmentId: string;
  /** 从什么时候开始算。 */
  startAt: number;
  /** 按间隔运行，毫秒。与 cron 必须且只能写一个。 */
  everyMs?: number;
  /** 按 cron 运行。与 everyMs 必须且只能写一个。 */
  cron?: string;
  timeZone?: string;
  /** 错过的运行怎么处理，默认 skip。 */
  misfire?: MisfirePolicy;
  /** catchUp 时最多补几次，默认 3。 */
  maxCatchUp?: number;
  /** 错过多久之内还算准时，默认 60 秒。skip 策略只运行这一段里的。 */
  graceMs?: number;
  /** 预检超时，毫秒，默认 5000。 */
  precheckTimeoutMs?: number;
  enabled?: boolean;
}

export interface DueRun {
  /** 一次运行一个标识，下游用它幂等。 */
  runId: string;
  scheduleId: string;
  /** 原定的触发时刻。 */
  scheduledAt: number;
  kind: 'scheduled' | 'catchUp';
}

export interface DueSet {
  runs: DueRun[];
  /** 按策略被丢弃的错过次数。 */
  dropped: number;
}

const MAX_TIMES = 10_000;
export const DEFAULT_GRACE_MS = 60_000;
export const DEFAULT_MAX_CATCH_UP = 3;

export function validateSchedule(schedule: Schedule): void {
  if (!schedule.id || schedule.prompt.trim().length === 0) throw new TypeError('计划需要有标识和提示词');
  if (!schedule.environmentId) throw new TypeError('计划必须指明运行的环境，不能默认在本机跑（FR-ORG-08）');
  const interval = schedule.everyMs !== undefined;
  const cron = schedule.cron;
  if (interval === (cron !== undefined)) throw new TypeError('everyMs 与 cron 必须且只能写一个');
  if (interval && !(Number.isFinite(schedule.everyMs) && (schedule.everyMs ?? 0) > 0)) {
    throw new TypeError('everyMs 必须是正数');
  }
  if (cron !== undefined) parseCron(cron);
}

/** (from, to] 之内原定的触发时刻，按先后顺序。 */
export function fireTimesBetween(schedule: Schedule, from: number, to: number): number[] {
  validateSchedule(schedule);
  const out: number[] = [];
  const every = schedule.everyMs;
  if (every !== undefined) {
    for (let index = Math.max(0, Math.floor((from - schedule.startAt) / every) + 1); out.length < MAX_TIMES; index += 1) {
      const at = schedule.startAt + index * every;
      if (at > to) break;
      out.push(at);
    }
    return out;
  }
  let cursor = Math.max(from, schedule.startAt - 1);
  for (let guard = 0; guard < MAX_TIMES; guard += 1) {
    const next = nextRun(schedule.cron ?? '', new Date(cursor), schedule.timeZone ?? 'UTC');
    if (next === null) break;
    const at = next.getTime();
    if (at > to) break;
    out.push(at);
    cursor = at;
  }
  return out;
}

/** 纯函数：从 lastRunAt 之后到 now 为止，按补跑策略应该执行哪些运行。 */
export function computeDue(schedule: Schedule, lastRunAt: number | null, now: number): DueSet {
  if (schedule.enabled === false) return { runs: [], dropped: 0 };
  const from = lastRunAt === null ? schedule.startAt - 1 : Math.max(lastRunAt, schedule.startAt - 1);
  const times = fireTimesBetween(schedule, from, now);
  const policy = schedule.misfire ?? 'skip';
  let chosen: { at: number; kind: 'scheduled' | 'catchUp' }[] = [];
  if (policy === 'catchUp') {
    const cap = schedule.maxCatchUp ?? DEFAULT_MAX_CATCH_UP;
    const kept = times.slice(Math.max(0, times.length - cap));
    chosen = kept.map((at, index) => ({ at, kind: index < kept.length - 1 ? 'catchUp' : 'scheduled' }));
  } else if (policy === 'runOnce') {
    const latest = times[times.length - 1];
    if (latest !== undefined) chosen = [{ at: latest, kind: times.length > 1 ? 'catchUp' : 'scheduled' }];
  } else {
    const grace = schedule.graceMs ?? DEFAULT_GRACE_MS;
    chosen = times.filter((at) => now - at <= grace).map((at) => ({ at, kind: 'scheduled' as const }));
  }
  return {
    runs: chosen.map((item) => ({
      runId: `${schedule.id}:${item.at}`,
      scheduleId: schedule.id,
      scheduledAt: item.at,
      kind: item.kind,
    })),
    dropped: times.length - chosen.length,
  };
}

export interface ScheduleStateStore {
  getLastRun(scheduleId: string): number | null;
  setLastRun(scheduleId: string, at: number): void;
}

export function createMemoryStateStore(): ScheduleStateStore {
  const last = new Map<string, number>();
  return {
    getLastRun: (scheduleId) => last.get(scheduleId) ?? null,
    setLastRun: (scheduleId, at) => {
      last.set(scheduleId, at);
    },
  };
}

export type CancelReason = 'precheck-timeout' | 'precheck-rejected';

export interface TickResult {
  /** 通过预检、交给了 onDue 的运行。 */
  dispatched: DueRun[];
  cancelled: { run: DueRun; reason: CancelReason }[];
  dropped: number;
}

export interface SchedulerOptions {
  now?: () => number;
  state?: ScheduleStateStore;
  /** 预检：比如环境是否可达。省略则不做预检。 */
  precheck?: (schedule: Schedule) => Promise<boolean> | boolean;
  onDue: (run: DueRun, schedule: Schedule) => void | Promise<void>;
  onCancelled?: (run: DueRun, schedule: Schedule, reason: CancelReason) => void;
  /** 用 start() 定时结算时，结算里冒出来的错误交给它；没给就不报。自己调 tick() 的，错误直接从 tick 抛出。 */
  onError?: (error: unknown) => void;
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class Scheduler {
  private readonly schedules = new Map<string, Schedule>();
  private readonly now: () => number;
  private readonly state: ScheduleStateStore;
  private readonly precheck: ((schedule: Schedule) => Promise<boolean> | boolean) | undefined;
  private readonly onDue: (run: DueRun, schedule: Schedule) => void | Promise<void>;
  private readonly onCancelled: ((run: DueRun, schedule: Schedule, reason: CancelReason) => void) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly setTimer: (fn: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private loop: unknown = null;
  private running = false;
  /** 有一轮结算还没跑完。 */
  private inFlight = false;

  constructor(options: SchedulerOptions) {
    this.now = options.now ?? Date.now;
    this.state = options.state ?? createMemoryStateStore();
    this.precheck = options.precheck;
    this.onDue = options.onDue;
    this.onCancelled = options.onCancelled;
    this.onError = options.onError;
    this.setTimer = options.setTimer ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  add(schedule: Schedule): void {
    validateSchedule(schedule);
    this.schedules.set(schedule.id, { ...schedule });
  }

  remove(scheduleId: string): boolean {
    return this.schedules.delete(scheduleId);
  }

  /** 结算一次：找出到期的运行，逐个过预检，通过的交给 onDue。 */
  async tick(): Promise<TickResult> {
    const now = this.now();
    const result: TickResult = { dispatched: [], cancelled: [], dropped: 0 };
    for (const schedule of [...this.schedules.values()]) {
      const due = computeDue(schedule, this.state.getLastRun(schedule.id), now);
      result.dropped += due.dropped;
      const latest = due.runs[due.runs.length - 1];
      if (latest === undefined) continue;
      // 先记下「已经跑到这一次」，再去做预检和派发：中途崩溃也不会把同一次运行派发两遍。
      this.state.setLastRun(schedule.id, latest.scheduledAt);
      for (const run of due.runs) {
        const verdict = await this.runPrecheck(schedule);
        if (verdict === 'ok') {
          result.dispatched.push(run);
          await this.onDue(run, schedule);
        } else {
          result.cancelled.push({ run, reason: verdict });
          this.onCancelled?.(run, schedule, verdict);
        }
      }
    }
    return result;
  }

  /** 定时结算，直到 stop。 */
  start(intervalMs = 1000): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      // stop 之后残留的那一次到点不再起作用。
      if (!this.running) return;
      this.loop = this.setTimer(loop, intervalMs);
      // 上一轮结算还没跑完（比如预检接连超时）就跳过这一次，两轮不会交错；错过的运行由后面的结算按补跑策略处理。
      if (this.inFlight) return;
      this.inFlight = true;
      this.tick().then(
        () => {
          this.inFlight = false;
        },
        (error: unknown) => {
          this.inFlight = false;
          try {
            this.onError?.(error);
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
    if (this.loop !== null) this.clearTimer(this.loop);
    this.loop = null;
  }

  private runPrecheck(schedule: Schedule): Promise<'ok' | CancelReason> {
    const precheck = this.precheck;
    if (precheck === undefined) return Promise.resolve('ok');
    const timeoutMs = schedule.precheckTimeoutMs ?? 5000;
    return new Promise((settle) => {
      let settled = false;
      let timer: unknown;
      const finish = (verdict: 'ok' | CancelReason): void => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        settle(verdict);
      };
      timer = this.setTimer(() => finish('precheck-timeout'), timeoutMs);
      Promise.resolve()
        .then(() => precheck(schedule))
        .then(
          (ok) => finish(ok ? 'ok' : 'precheck-rejected'),
          () => finish('precheck-rejected'),
        );
    });
  }
}
