/**
 * 编排器各部分共用的事实来源与工具（DP-6）。
 *
 * 编排器自己不做 I/O：命令裁决成事件，事件、投影、回执、待执行的副作用在同一个事务里提交，
 * 副作用由 SessionRunner 在提交之后执行。按领域拆在几个文件里，都只依赖这里定义的 Core。
 */
import type { EnvironmentSettings, EventEnvelope, EventPayload, ProviderCapabilities, ThreadStatus } from '@marina/contracts';
import type { Inbox } from '../inbox/index.ts';
import type { Permissions } from '../permissions/index.ts';
import type { Projects } from '../projects.ts';
import type { Effect, Store, Tx } from '../store.ts';
import type { Threads } from '../threads/index.ts';
import type { Workspace } from '../workspace/index.ts';

/** 内核装配好的领域模块。编排器只跟这些入口类打交道，不碰它们的内部文件。 */
export interface KernelModules {
  profiles?: Pick<import('../providers/profiles.ts').Profiles, 'find' | 'label'> &
    Partial<Pick<import('../providers/profiles.ts').Profiles, 'environment'>>;
  workspace: Workspace;
  threads: Threads;
  permissions: Permissions;
  inbox: Inbox;
  projects: Projects;
}

/** 命令裁决与事件处理共用的事实来源。Orchestrator 类实现了它。 */
export interface Core {
  readonly store: Store;
  readonly waits: import('../wake/runtime.ts').ThreadWaits;
  readonly modules: KernelModules;
  readonly environment: { id: string; name: string };
  /** 驱动的能力声明；没有这个驱动时为 undefined。 */
  capabilities(driverId: string): Readonly<ProviderCapabilities> | undefined;
  now(): number;
  newId(): string;
  /** 本进程里这个线程是否有活着的会话。 */
  hasSession(threadId: string): boolean;
  hasBackground(threadId: string): boolean;
  cancelPreparation?(threadId: string): void;
  usesWorkspace(threadId: string): boolean;
  commit(threadId: string, events: EventPayload[]): void;
  /** 活着的会话能不能即时切换运行模式（FR-PRM-08）。 */
  sessionSupportsModeSwitch(threadId: string): boolean;
  /** 结束会话但不归档线程（闲置回收用）。随后的退出事件用给定的原因。 */
  endSession(threadId: string, reason: string): void;
  /** 取回为这个线程预留的退出原因，取出即清除；没有预留时为 null。 */
  takeExitReason(threadId: string): string | null;
  /**
   * 记下“这个线程空下来之后要重启会话”：驱动做不到即时切换运行模式，模式是启动时定下的，
   * 而此刻正在跑的这一轮不该因为切换模式被打断（FR-PRM-08）。
   */
  deferRestart(threadId: string): void;
  restartPending(threadId: string): boolean;
  /** 这个线程是否等着重启；取出即清除。 */
  takeDeferredRestart(threadId: string): boolean;
  /**
   * 记一笔后台任务或子智能体的起止，闲置回收要靠它判断线程是不是真的闲下来了（6.3.3）。
   * taskId 为 null 表示这个线程名下的后台任务全部结束（会话退出了）。
   */
  noteBackground(threadId: string, taskId: string | null, started: boolean): void;
  /** 环境级设置。裁决里要用到其中几项，例如工作树的清理策略。 */
  settings(): EnvironmentSettings;
}

/**
 * 一次事务里累积的事件、状态变更与副作用。事务提交之后再统一通知订阅者、执行副作用，
 * 所以监听器永远不会看到未提交的东西。
 */
export class Sink {
  readonly committed: EventEnvelope[] = [];
  /** 事务提交之后才执行的收尾（有 I/O，不能放在事务里）。 */
  readonly after: (() => void | Promise<void>)[] = [];
  readonly at: number;
  private readonly tx: Tx;

  constructor(tx: Tx, at: number) {
    this.tx = tx;
    this.at = at;
  }

  get inTransaction(): Tx {
    return this.tx;
  }

  add(threadId: string, payload: EventPayload): EventEnvelope {
    const event = this.tx.appendEvent(threadId, payload, this.at);
    this.committed.push(event);
    return event;
  }

  setState(threadId: string, status: ThreadStatus, reason: string | null): void {
    this.tx.updateThreadState(threadId, status, reason, this.at);
    this.add(threadId, { type: 'thread.state', status, reason });
  }

  effect(threadId: string, effect: Effect): void {
    this.tx.enqueueEffect(threadId, effect, this.at);
  }
}

/** 终端型驱动：输出是原始终端字节流，读不出回合边界，也呈现不了结构化请求。 */
export const isTerminal = (capabilities: Readonly<ProviderCapabilities> | undefined): boolean =>
  capabilities === undefined || capabilities.output === 'terminal';

/** 回合进行中能不能插话。终端里按键本来就可以随时输入，所以终端型驱动算能。 */
export const canSteer = (capabilities: Readonly<ProviderCapabilities> | undefined): boolean =>
  capabilities === undefined || capabilities.output === 'terminal' || capabilities.supportsSteer === true;

export function defaultTitle(program: string, cwd: string): string {
  const name = program.split('/').pop() ?? program;
  const folder = cwd.split('/').filter(Boolean).pop() ?? cwd;
  return `${name} · ${folder}`;
}

/** 结束会话、恢复等路径上，把还没人处理的请求类待办全部收尾，并留下事件。by 记成 system：不是人答的。 */
export function closeOpenRequests(tx: Tx, threadId: string, resolution: string, sink: Sink): void {
  for (const item of tx.openInboxItems(threadId)) {
    tx.resolveInboxItem(item.id, resolution, sink.at);
    sink.add(threadId, {
      type: 'inbox.resolved',
      itemId: item.id,
      requestId: item.requestId,
      resolution: { text: resolution },
      by: 'system',
    });
  }
}
