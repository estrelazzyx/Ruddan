/**
 * 任务与尝试（FR-ORG-10），以及可证明的存活（DP-10）。
 *
 * 一次任务可以有多次尝试，两者状态分开记。完成消息恰好一次：带着任务与尝试的标识进入待确认队列，
 * 下游确认之前可以重投，消费方按这对标识去重，重投不会第二次生效。
 * 停止只认肯定的退出证据。沉默、超时、没收到退出信号，都不能证明进程已经退出（DP-10）：
 * 拿不到证据的任务标成「状态未知」，只有人能了结，任何自动流程都动不了它，也不会被回收。
 * 这是纯逻辑：进程的启动、退出证据都由调用方提供，这里不启动任何东西。
 */
export const BREAKER_THRESHOLD = 3;

export type TaskState =
  | 'pending'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed'
  /** 连续启动失败到了阈值，不再自动启动，等人复位。 */
  | 'circuitOpen'
  /** 想停但拿不到退出证据。不自动回收。 */
  | 'unknown';

export type AttemptState = 'starting' | 'running' | 'waiting' | 'stopping' | 'completed' | 'stopped' | 'failed';

/** 退出证据：调用方实际观察到的进程结束方式。 */
export type ExitEvidence =
  | { kind: 'exited'; code: number }
  | { kind: 'signaled'; signal: string }
  | { kind: 'error'; message: string };

export interface Attempt {
  id: string;
  /** 第几次尝试，从 1 开始。 */
  n: number;
  state: AttemptState;
  startedAt: number | null;
  endedAt: number | null;
  exit: ExitEvidence | null;
  /** 停止没有拿到退出证据。 */
  unproven: boolean;
}

export interface Task {
  id: string;
  title: string;
  /** 上级任务；顶层任务为 null。 */
  parentTaskId: string | null;
  state: TaskState;
  /** 连续启动失败的次数。启动成功后清零。 */
  consecutiveStartFailures: number;
  stopRequested: boolean;
  /** 进入当前状态的原因。 */
  reason: string | null;
  attempts: Attempt[];
}

export interface CompletionMessage {
  taskId: string;
  attemptId: string;
}

export type Actor = { kind: 'human'; deviceId: string } | { kind: 'automation'; name: string };

export type TaskErrorCode =
  | 'unknown-task'
  | 'unknown-attempt'
  | 'invalid-transition'
  | 'circuit-open'
  | 'needs-human'
  | 'proof-required'
  | 'duplicate-task';

export class TaskError extends Error {
  readonly code: TaskErrorCode;

  constructor(code: TaskErrorCode, message: string) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
  }
}

export function isExitEvidence(value: unknown): value is ExitEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const evidence = value as { kind?: unknown };
  return evidence.kind === 'exited' || evidence.kind === 'signaled' || evidence.kind === 'error';
}

function allow(task: Task, action: string, from: readonly TaskState[]): void {
  if (!from.includes(task.state)) {
    throw new TaskError('invalid-transition', `任务 ${task.id} 现在是「${task.state}」，不能${action}`);
  }
}

function requireHuman(actor: Actor | undefined, action: string): void {
  if (actor?.kind !== 'human') throw new TaskError('needs-human', `${action}必须由人来发起`);
}

/** 消费方：按任务与尝试去重，保证同一条完成消息只生效一次。 */
export class CompletionInbox {
  private readonly applied = new Set<string>();

  /** 重复投递返回 duplicate，不执行 effect。 */
  apply(message: CompletionMessage, effect: (message: CompletionMessage) => void): 'applied' | 'duplicate' {
    const key = `${message.taskId}/${message.attemptId}`;
    if (this.applied.has(key)) return 'duplicate';
    this.applied.add(key);
    effect(message);
    return 'applied';
  }

  appliedKeys(): string[] {
    return [...this.applied];
  }

  restoreApplied(keys: readonly string[]): void {
    for (const key of keys) this.applied.add(key);
  }
}

export interface LedgerSnapshot {
  tasks: Task[];
  unacked: CompletionMessage[];
}

export class TaskLedger {
  private readonly tasks = new Map<string, Task>();
  private readonly unacked = new Map<string, CompletionMessage>();
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  create(input: { id: string; title: string; parentTaskId?: string | null }): Readonly<Task> {
    if (this.tasks.has(input.id)) throw new TaskError('duplicate-task', `任务 ${input.id} 已经存在`);
    const task: Task = {
      id: input.id,
      title: input.title,
      parentTaskId: input.parentTaskId ?? null,
      state: 'pending',
      consecutiveStartFailures: 0,
      stopRequested: false,
      reason: null,
      attempts: [],
    };
    this.tasks.set(task.id, task);
    return task;
  }

  get(taskId: string): Readonly<Task> | undefined {
    return this.tasks.get(taskId);
  }

  /** 自动流程可以回收的任务：已经了结，并且没有拿不到退出证据的尝试。 */
  reclaimable(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (task === undefined) return false;
    const settled = task.state === 'completed' || task.state === 'failed' || task.state === 'stopped';
    return settled && !task.attempts.some((attempt) => attempt.unproven);
  }

  private require(taskId: string): Task {
    const task = this.tasks.get(taskId);
    if (task === undefined) throw new TaskError('unknown-task', `没有这个任务：${taskId}`);
    return task;
  }

  private attempt(task: Task, attemptId: string): Attempt {
    const attempt = task.attempts.find((item) => item.id === attemptId);
    if (attempt === undefined) throw new TaskError('unknown-attempt', `任务 ${task.id} 没有这次尝试：${attemptId}`);
    return attempt;
  }

  /** 开始一次新的尝试。熔断之后拒绝，等人复位。 */
  requestStart(taskId: string): Readonly<Attempt> {
    const task = this.require(taskId);
    if (task.state === 'circuitOpen') {
      throw new TaskError('circuit-open', `任务 ${taskId} 连续 ${BREAKER_THRESHOLD} 次启动失败，已熔断，需要人来复位`);
    }
    allow(task, '启动', ['pending', 'failed']);
    const attempt: Attempt = {
      id: `${taskId}:${task.attempts.length + 1}`,
      n: task.attempts.length + 1,
      state: 'starting',
      startedAt: this.now(),
      endedAt: null,
      exit: null,
      unproven: false,
    };
    task.attempts.push(attempt);
    task.state = 'starting';
    task.stopRequested = false;
    task.reason = null;
    return attempt;
  }

  /** 派发前等待人工处理。尝试还没有送达，下次继续同一次尝试，不计为一次进程启动。 */
  deferStart(taskId: string, reason: string): void {
    const task = this.require(taskId);
    allow(task, '暂缓启动', ['starting']);
    task.state = 'waiting';
    task.reason = reason;
  }

  resumeStart(taskId: string): void {
    const task = this.require(taskId);
    allow(task, '继续启动', ['waiting']);
    if (task.attempts.at(-1)?.state !== 'starting') {
      throw new TaskError('invalid-transition', '已经派发的任务不能继续启动。');
    }
    task.state = 'starting';
    task.reason = null;
  }

  /** 拿到了提供方「回合已开始」之类的真实信号才算启动成功，连续失败的计数在这里清零。 */
  markStarted(taskId: string, attemptId: string): void {
    const task = this.require(taskId);
    allow(task, '确认启动', ['starting']);
    const attempt = this.attempt(task, attemptId);
    attempt.state = 'running';
    task.state = 'running';
    task.consecutiveStartFailures = 0;
    task.reason = null;
  }

  markStartFailed(taskId: string, attemptId: string, reason: string): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '记录启动失败', ['starting']);
    const attempt = this.attempt(task, attemptId);
    attempt.state = 'failed';
    attempt.endedAt = this.now();
    task.consecutiveStartFailures += 1;
    if (task.consecutiveStartFailures >= BREAKER_THRESHOLD) {
      task.state = 'circuitOpen';
      task.reason = `连续 ${task.consecutiveStartFailures} 次启动失败（最近一次：${reason}），已熔断`;
    } else {
      task.state = 'failed';
      task.reason = reason;
    }
    return task;
  }

  markWaiting(taskId: string, reason: string): void {
    const task = this.require(taskId);
    allow(task, '标记等待', ['running']);
    task.attempts.at(-1)!.state = 'waiting';
    task.state = 'waiting';
    task.reason = reason;
  }

  markRunning(taskId: string): void {
    const task = this.require(taskId);
    allow(task, '恢复运行', ['waiting']);
    task.attempts.at(-1)!.state = 'running';
    task.state = 'running';
    task.reason = null;
  }

  /** 任务完成。完成消息进入待确认队列，带任务与尝试的标识。 */
  complete(taskId: string, attemptId: string): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '完成', ['running', 'waiting']);
    const attempt = this.attempt(task, attemptId);
    if (attempt.state !== 'running' && attempt.state !== 'waiting') {
      throw new TaskError('invalid-transition', `尝试 ${attemptId} 现在是「${attempt.state}」，不能完成`);
    }
    attempt.state = 'completed';
    attempt.endedAt = this.now();
    task.state = 'completed';
    task.reason = null;
    this.unacked.set(taskId, { taskId, attemptId });
    return task;
  }

  /** 提供方出错、进程以错误方式结束。 */
  markFailed(taskId: string, attemptId: string, reason: string): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '标记失败', ['starting', 'running', 'waiting']);
    const attempt = this.attempt(task, attemptId);
    attempt.state = 'failed';
    attempt.endedAt = this.now();
    task.state = 'failed';
    task.reason = reason;
    return task;
  }

  /** 宿主在创建进程之前已撤销待发指令。不能用于可能已派发的尝试。 */
  cancelUnlaunched(taskId: string, attemptId: string): void {
    const task = this.require(taskId);
    allow(task, '撤销启动', ['starting']);
    const attempt = this.attempt(task, attemptId);
    if (attempt !== task.attempts.at(-1) || attempt.state !== 'starting') {
      throw new TaskError('invalid-transition', '只能撤销本次尚未派发的启动。');
    }
    task.stopRequested = true;
    task.state = attempt.state = 'stopped';
    task.reason = '已在启动前取消';
    attempt.endedAt = this.now();
  }

  /** 请求停止。到这里只是「想停」，还没有停。 */
  requestStop(taskId: string): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '请求停止', ['starting', 'running', 'waiting']);
    task.stopRequested = true;
    task.state = 'stopping';
    task.reason = '已请求停止，等待退出证据';
    const latest = task.attempts[task.attempts.length - 1];
    if (latest !== undefined && (latest.state === 'starting' || latest.state === 'running' || latest.state === 'waiting')) {
      latest.state = 'stopping';
    }
    return task;
  }

  /** 拿到了肯定的退出证据，才算停了。没有证据就调用，直接报错。 */
  confirmStopped(taskId: string, attemptId: string, exit: ExitEvidence | undefined): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '确认停止', ['stopping']);
    if (!isExitEvidence(exit)) {
      throw new TaskError('proof-required', `任务 ${taskId} 没有退出证据：沉默、超时都不能证明进程已经退出`);
    }
    const attempt = this.attempt(task, attemptId);
    if (attempt.state !== 'stopping') {
      throw new TaskError('invalid-transition', `尝试 ${attemptId} 现在是「${attempt.state}」，不能确认停止`);
    }
    attempt.state = 'stopped';
    attempt.endedAt = this.now();
    attempt.exit = exit;
    task.state = 'stopped';
    task.reason = null;
    return task;
  }

  /** 拿不到退出证据：如实标成「状态未知」。不自动回收，等人了结。 */
  markUnknown(taskId: string, attemptId: string, why: string): Readonly<Task> {
    const task = this.require(taskId);
    allow(task, '标记状态未知', ['starting', 'running', 'waiting', 'stopping']);
    const attempt = this.attempt(task, attemptId);
    attempt.unproven = true;
    task.state = 'unknown';
    task.reason = why;
    return task;
  }

  /** 只有人能了结「状态未知」：要么拿到退出证据确认已停，要么确认它还在跑。 */
  resolveUnknown(
    taskId: string,
    actor: Actor | undefined,
    resolution: { kind: 'stopped'; attemptId: string; exit: ExitEvidence } | { kind: 'running'; attemptId: string },
  ): Readonly<Task> {
    const task = this.require(taskId);
    requireHuman(actor, '了结状态未知的任务');
    allow(task, '了结', ['unknown']);
    const attempt = this.attempt(task, resolution.attemptId);
    if (resolution.kind === 'stopped') {
      if (!isExitEvidence(resolution.exit)) {
        throw new TaskError('proof-required', '确认已停需要退出证据');
      }
      attempt.state = 'stopped';
      attempt.endedAt = this.now();
      attempt.exit = resolution.exit;
      task.state = 'stopped';
    } else {
      attempt.state = 'running';
      task.state = 'running';
    }
    attempt.unproven = false;
    task.reason = null;
    return task;
  }

  /** 熔断之后由人复位。 */
  resetBreaker(taskId: string, actor: Actor | undefined): Readonly<Task> {
    const task = this.require(taskId);
    requireHuman(actor, '复位熔断');
    allow(task, '复位', ['circuitOpen']);
    task.state = 'pending';
    task.consecutiveStartFailures = 0;
    task.reason = null;
    return task;
  }

  unackedCompletions(): CompletionMessage[] {
    return [...this.unacked.values()];
  }

  ackCompletion(taskId: string): boolean {
    return this.unacked.delete(taskId);
  }

  /** 交给调用方持久化；重启后用 restore 恢复。 */
  snapshot(): LedgerSnapshot {
    return {
      tasks: JSON.parse(JSON.stringify([...this.tasks.values()])) as Task[],
      unacked: [...this.unacked.values()],
    };
  }

  restore(snapshot: LedgerSnapshot): void {
    this.tasks.clear();
    this.unacked.clear();
    for (const task of snapshot.tasks) this.tasks.set(task.id, JSON.parse(JSON.stringify(task)) as Task);
    for (const message of snapshot.unacked) this.unacked.set(message.taskId, message);
  }
}
