/**
 * 首启向导的状态机（FR-INS-03）。
 *
 * 三件事按顺序完成：扫描本机已安装并已登录的智能体；打开或克隆一个项目；发出第一条消息。
 * 开始之前先做首启告知（FR-INS-05）。状态是纯数据，持久化由调用方注入，重启后从断点继续。
 * 这里只产出「要做什么」，真正去建线程、发消息的是服务端。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ScanSummary } from './scan.ts';
import type { PermissionMode } from '@marina/contracts';

export const FIRST_RUN_STEPS = ['disclose', 'scan', 'project', 'firstMessage'] as const;
export type FirstRunStep = (typeof FIRST_RUN_STEPS)[number];
export type StepStatus = 'pending' | 'done' | 'skipped';

/** 「通用终端」的驱动标识：不需要任何智能体的入口（FR-INS-04）。 */
export const GENERIC_TERMINAL_DRIVER = 'terminal';

export interface StepState {
  status: StepStatus;
  /** 跳过的原因；没有则为 null。 */
  reason: string | null;
  at: number | null;
}

export interface FirstRunState {
  version: 1;
  startedAt: number;
  finishedAt: number | null;
  steps: Record<FirstRunStep, StepState>;
  scan: ScanSummary | null;
  project: { path: string | null; source: 'opened' | 'cloned' | null };
  firstMessage: { threadId: string | null; driver: string | null };
}

export type FirstRunAction =
  | { type: 'start'; now: number }
  | { type: 'reset'; now: number }
  | { type: 'disclose.acknowledged'; now: number }
  | { type: 'scan.completed'; now: number; summary: ScanSummary }
  | { type: 'project.opened'; now: number; path: string }
  | { type: 'project.cloned'; now: number; path: string }
  | { type: 'project.skipped'; now: number; reason: string }
  | { type: 'firstMessage.sent'; now: number; threadId: string; driver: string; profile?: ConfirmedProfile }
  | { type: 'firstMessage.skipped'; now: number; reason: string };

/** 去掉时间戳的动作，由 FirstRunWizard 补上当前时间。 */
export type FirstRunIntent<T = FirstRunAction> = T extends { now: number } ? Omit<T, 'now'> : never;

const PENDING: StepState = { status: 'pending', reason: null, at: null };

export function createFirstRun(now: number): FirstRunState {
  return {
    version: 1,
    startedAt: now,
    finishedAt: null,
    steps: { disclose: PENDING, scan: PENDING, project: PENDING, firstMessage: PENDING },
    scan: null,
    project: { path: null, source: null },
    firstMessage: { threadId: null, driver: null },
  };
}

/** 第一个还没完成的步骤；都完成了返回 null。 */
export function nextStep(state: FirstRunState): FirstRunStep | null {
  return FIRST_RUN_STEPS.find((step) => state.steps[step].status === 'pending') ?? null;
}

export function isFinished(state: FirstRunState): boolean {
  return nextStep(state) === null;
}

function assertPriorDone(state: FirstRunState, step: FirstRunStep): void {
  const blocker = FIRST_RUN_STEPS.slice(0, FIRST_RUN_STEPS.indexOf(step)).find(
    (prior) => state.steps[prior].status === 'pending',
  );
  if (blocker !== undefined) throw new Error(`上一步还没有完成：${blocker}`);
}

function withStep(state: FirstRunState, step: FirstRunStep, status: StepStatus, now: number, reason: string | null = null): FirstRunState {
  const next: FirstRunState = { ...state, steps: { ...state.steps, [step]: { status, reason, at: now } } };
  return { ...next, finishedAt: isFinished(next) ? now : null };
}

function assertReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0) throw new Error('跳过需要写明原因');
  return trimmed;
}

/** 纯函数 reducer。重复同一个动作不会改变状态；顺序不对抛错。 */
export function reduceFirstRun(state: FirstRunState | null, action: FirstRunAction): FirstRunState {
  if (action.type === 'start') return state ?? createFirstRun(action.now);
  if (action.type === 'reset') return createFirstRun(action.now);
  if (state === null) throw new Error('首启向导还没有开始');
  if (isFinished(state)) return state;

  switch (action.type) {
    case 'disclose.acknowledged':
      if (state.steps.disclose.status !== 'pending') return state;
      return withStep(state, 'disclose', 'done', action.now);
    case 'scan.completed': {
      assertPriorDone(state, 'scan');
      // 扫描可以重来（比如用户登录之后），但后两步还没有推进才行。
      const progressed = state.steps.project.status !== 'pending' || state.steps.firstMessage.status !== 'pending';
      if (state.steps.scan.status !== 'pending' && progressed) return state;
      return withStep({ ...state, scan: action.summary }, 'scan', 'done', action.now);
    }
    case 'project.opened':
    case 'project.cloned': {
      assertPriorDone(state, 'project');
      if (state.steps.project.status !== 'pending') return state;
      const source = action.type === 'project.opened' ? 'opened' : 'cloned';
      return withStep({ ...state, project: { path: action.path, source } }, 'project', 'done', action.now);
    }
    case 'project.skipped': {
      assertPriorDone(state, 'project');
      if (state.steps.project.status !== 'pending') return state;
      // 不关联项目也可以开始：线程支持临时的（FR-THR-02）。
      return withStep({ ...state, project: { path: null, source: null } }, 'project', 'skipped', action.now, assertReason(action.reason));
    }
    case 'firstMessage.sent': {
      assertPriorDone(state, 'firstMessage');
      if (state.steps.firstMessage.status !== 'pending') return state;
      if (!driverAllowed(state, action.driver, action.profile)) {
        throw new Error(`智能体「${action.driver}」现在用不了，不能用它发第一条消息`);
      }
      return withStep(
        { ...state, firstMessage: { threadId: action.threadId, driver: action.driver } },
        'firstMessage',
        'done',
        action.now,
      );
    }
    case 'firstMessage.skipped': {
      assertPriorDone(state, 'firstMessage');
      if (state.steps.firstMessage.status !== 'pending') return state;
      return withStep(state, 'firstMessage', 'skipped', action.now, assertReason(action.reason));
    }
  }
}

/** 由主机从实例登记表核对。专用路径可用不等于默认 PATH 上有该程序。 */
type ConfirmedProfile = { id: string; driverId: string };

function driverAllowed(state: FirstRunState, driver: string, profile?: ConfirmedProfile): boolean {
  if (profile) return !!profile.id && profile.driverId === driver && driver !== GENERIC_TERMINAL_DRIVER && driver !== 'pty';
  return driver === GENERIC_TERMINAL_DRIVER || (state.scan?.usable ?? []).includes(driver) ||
    !!state.scan?.selectable?.includes(driver);
}

export interface FirstMessageInput {
  text: string;
  profile?: ConfirmedProfile;
  /** 省略时取第一个可用的智能体；一个都没有时用通用终端。 */
  driver?: string;
}

/** 第一条消息固定用监督模式：新线程的默认模式（DP-9）。写成常量是为了在契约给这个取值改名时编译不过。 */
const SUPERVISED = 'supervised' satisfies PermissionMode;

/** 第一条消息怎么发。模式固定为监督：新线程的默认模式（DP-9）。 */
export interface FirstMessagePlan {
  projectPath: string | null;
  driver: string;
  text: string;
  mode: typeof SUPERVISED;
}

/** 服务端按这个计划去建线程并发送；发完之后派发 firstMessage.sent。 */
export function planFirstMessage(state: FirstRunState, input: FirstMessageInput): FirstMessagePlan {
  const text = input.text.trim();
  if (text.length === 0) throw new Error('第一条消息不能为空');
  const driver = input.driver ?? (state.scan?.usable[0] ?? GENERIC_TERMINAL_DRIVER);
  if (!driverAllowed(state, driver, input.profile)) {
    throw new Error(`智能体「${driver}」现在用不了，不能用它发第一条消息`);
  }
  return { projectPath: state.project.path, driver, text, mode: SUPERVISED };
}

export interface FirstRunStore {
  load(): Promise<FirstRunState | null> | FirstRunState | null;
  save(state: FirstRunState): Promise<void> | void;
}

function isState(value: unknown): value is FirstRunState {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<FirstRunState>;
  if (candidate.version !== 1 || typeof candidate.steps !== 'object' || candidate.steps === null) return false;
  return FIRST_RUN_STEPS.every((step) => {
    const entry = candidate.steps?.[step];
    return entry !== undefined && ['pending', 'done', 'skipped'].includes(entry.status);
  });
}

/** 基于 JSON 文件的默认存储：临时文件加改名，写一半崩溃也不会留下残缺的状态。 */
export function createJsonFileStore(file: string): FirstRunStore {
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as { code?: string } | undefined)?.code === 'ENOENT') return null;
        throw error;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        return isState(parsed) ? parsed : null;
      } catch {
        // 文件坏了就从头开始，不让一次损坏的写入把用户永远挡在向导外面。
        return null;
      }
    },
    async save(state) {
      await mkdir(dirname(file), { recursive: true });
      const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(temp, file);
    },
  };
}

export class FirstRunWizard {
  private readonly store: FirstRunStore;
  private readonly now: () => number;

  constructor(options: { store: FirstRunStore; now?: () => number }) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  /** 当前进度。还没开始时返回一个全新的状态，但不落盘。 */
  async current(): Promise<FirstRunState> {
    return (await this.store.load()) ?? createFirstRun(this.now());
  }

  async dispatch(intent: FirstRunIntent): Promise<FirstRunState> {
    const state = await this.current();
    const next = reduceFirstRun(state, { ...intent, now: this.now() } as FirstRunAction);
    await this.store.save(next);
    return next;
  }
}
