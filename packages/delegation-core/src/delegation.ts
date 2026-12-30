/**
 * 委派（FR-ORG-01、02、03）与工作者的审批规则（FR-ORG-11）。
 *
 * 父线程可以把子任务委派给另一个智能体或模型，放在同一工作树、独立工作树或另一台已链接的机器上。
 * 这里只产出「子线程描述」和线程之间的归属关系；真正创建线程、启动进程由调用方去做。
 * - 子智能体的权限不得高于父线程的模式；父线程收严，后代的上限跟着收严。
 * - 停止父线程会一并停止它委派的子智能体，包含孙辈。
 * - 提供方原生的子智能体是只读镜像：发给它的消息改投父线程；被委派的子智能体有自己的对话，可以交互。
 */
import { randomBytes } from 'node:crypto';
import { assertMode, isPermissionMode, stricter } from './mode.ts';
import type { PermissionMode } from './mode.ts';
import type { Actor } from './task.ts';

export type Placement = 'sameWorktree' | 'newWorktree' | 'linkedEnvironment';

export type DelegationTarget =
  | { kind: 'agent'; driverId: string }
  | { kind: 'model'; driverId: string; model: string };

export interface DelegateInput {
  parentThreadId: string;
  parentTaskId: string | null;
  title: string;
  prompt: string;
  target: DelegationTarget;
  placement: Placement;
  /** 在另一台已链接的机器上工作时必填。 */
  environmentId?: string;
}

export interface DelegationContext {
  parentMode: PermissionMode;
  parentEnvironmentId?: string;
  /** 两个环境之间有没有链接；有则返回链接的权限级别，没有返回 null。 */
  linkLevel?: (from: string, to: string) => PermissionMode | null;
  /** 生成标识，参数是前缀。 */
  newId?: (prefix: string) => string;
}

/** 交给调用方去创建的子线程。 */
export interface ChildThreadPlan {
  taskId: string;
  childThreadId: string;
  parentThreadId: string;
  parentTaskId: string | null;
  title: string;
  prompt: string;
  target: DelegationTarget;
  placement: Placement;
  environmentId: string | null;
  /** 子线程的运行模式上限：不高于父线程，也不高于环境链接的级别。 */
  mode: PermissionMode;
}

export type DelegationErrorCode = 'empty' | 'missing-environment' | 'no-link' | 'unknown-thread';

export class DelegationError extends Error {
  readonly code: DelegationErrorCode;

  constructor(code: DelegationErrorCode, message: string) {
    super(message);
    this.name = 'DelegationError';
    this.code = code;
  }
}

function defaultNewId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

/** 定出子线程怎么建。只算计划，不改任何状态。 */
export function planDelegation(input: DelegateInput, context: DelegationContext): ChildThreadPlan {
  const title = input.title.trim();
  const prompt = input.prompt.trim();
  if (title.length === 0 || prompt.length === 0) throw new DelegationError('empty', '子任务的标题和提示词不能为空');

  let ceiling = assertMode(context.parentMode, '父线程的运行模式');
  let environmentId: string | null = null;
  if (input.placement === 'linkedEnvironment') {
    const from = context.parentEnvironmentId;
    const to = input.environmentId;
    if (!from || !to) {
      throw new DelegationError('missing-environment', '在另一台机器上工作需要指明那台环境');
    }
    const level = context.linkLevel?.(from, to) ?? null;
    if (level === null) {
      throw new DelegationError('no-link', `环境 ${from} 与 ${to} 之间没有链接，不能把子任务派过去`);
    }
    // 权限不得超过链接级别（FR-ENV-08）。
    ceiling = stricter(ceiling, assertMode(level, '环境链接的级别'));
    environmentId = to;
  }

  const newId = context.newId ?? defaultNewId;
  return {
    taskId: newId('task'),
    childThreadId: newId('thread'),
    parentThreadId: input.parentThreadId,
    parentTaskId: input.parentTaskId,
    title,
    prompt,
    target: { ...input.target },
    placement: input.placement,
    environmentId,
    mode: ceiling,
  };
}

export type NodeKind = 'thread' | 'delegated' | 'nativeSubagent';

export interface ThreadNode {
  threadId: string;
  parentThreadId: string | null;
  /** `delegated`：被委派的子智能体，有自己的对话；`nativeSubagent`：提供方原生的子智能体，只读镜像。 */
  kind: NodeKind;
  taskId: string | null;
  /** 当前允许的最宽运行模式。 */
  mode: PermissionMode;
}

export interface StopEntry {
  threadId: string;
  taskId: string | null;
  /** 相对发起停止的那个线程的深度，它自己是 0。 */
  depth: number;
}

/** 线程之间的委派关系。 */
export class DelegationTree {
  private readonly nodes = new Map<string, ThreadNode>();

  add(node: ThreadNode): void {
    if (node.parentThreadId !== null && !this.nodes.has(node.parentThreadId)) {
      throw new DelegationError('unknown-thread', `父线程还没有登记：${node.parentThreadId}`);
    }
    if (!isPermissionMode(node.mode)) throw new TypeError(`不是有效的运行模式：${String(node.mode)}`);
    this.nodes.set(node.threadId, { ...node });
  }

  get(threadId: string): Readonly<ThreadNode> | undefined {
    const node = this.nodes.get(threadId);
    return node === undefined ? undefined : { ...node };
  }

  private require(threadId: string): ThreadNode {
    const node = this.nodes.get(threadId);
    if (node === undefined) throw new DelegationError('unknown-thread', `没有这个线程：${threadId}`);
    return node;
  }

  children(threadId: string): ThreadNode[] {
    return [...this.nodes.values()].filter((node) => node.parentThreadId === threadId).map((node) => ({ ...node }));
  }

  /** 全部后代，广度优先，不含自己。 */
  descendants(threadId: string): ThreadNode[] {
    this.require(threadId);
    const out: ThreadNode[] = [];
    let frontier = [threadId];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const child of this.nodes.values()) {
          if (child.parentThreadId === id) {
            out.push({ ...child });
            next.push(child.threadId);
          }
        }
      }
      frontier = next;
    }
    return out;
  }

  private depth(node: ThreadNode): number {
    let depth = 0;
    let current: ThreadNode | undefined = node;
    while (current?.parentThreadId !== null && current?.parentThreadId !== undefined) {
      depth += 1;
      current = this.nodes.get(current.parentThreadId);
    }
    return depth;
  }

  /** 把一个线程及其全部后代的上限收严到 newMode。只收严，不放宽。返回发生变化的节点。 */
  tighten(threadId: string, newMode: PermissionMode): ThreadNode[] {
    const target = assertMode(newMode, '新的运行模式');
    const changed: ThreadNode[] = [];
    for (const node of [this.require(threadId), ...this.descendants(threadId)]) {
      const next = stricter(node.mode, target);
      const stored = this.nodes.get(node.threadId);
      if (stored !== undefined && next !== stored.mode) {
        stored.mode = next;
        changed.push({ ...stored });
      }
    }
    return changed;
  }

  /**
   * 停止计划：后代里被委派的子任务先停，最深的在前，最后才是发起停止的线程。
   * 每一项都要拿到退出证据才算停了（见 task.ts）。原生子智能体随它的父进程一起结束，不单独停。
   */
  stopPlan(threadId: string): StopEntry[] {
    const root = this.require(threadId);
    const entries: StopEntry[] = this.descendants(threadId)
      .filter((node) => node.kind !== 'nativeSubagent')
      .map((node) => ({ threadId: node.threadId, taskId: node.taskId, depth: this.depth(node) }));
    entries.sort((a, b) => b.depth - a.depth);
    entries.push({ threadId, taskId: root.taskId, depth: 0 });
    return entries;
  }

  /** 一条消息该发给谁：原生子智能体是只读镜像，发给它的消息改投父线程。 */
  routeMessage(targetThreadId: string): { to: string; redirected: boolean } {
    const node = this.require(targetThreadId);
    if (node.kind !== 'nativeSubagent' || node.parentThreadId === null) {
      return { to: targetThreadId, redirected: false };
    }
    return { to: node.parentThreadId, redirected: true };
  }
}

export type ApprovalVerdict = { ok: true } | { ok: false; reason: 'worker-needs-human' };

/**
 * 一次审批能不能由这个发起者决定。工作者的权限提示默认只能由人批准（FR-ORG-11、DP-9）：
 * 自动流程（包括协调者智能体自己）不能替工作者放行。
 */
export function decideApproval(
  options: { approver: Actor; subject: 'worker' | 'thread' },
  policy: { workersHumanOnly?: boolean } = {},
): ApprovalVerdict {
  const automation = options.approver.kind !== 'human';
  if (options.subject === 'worker' && automation && policy.workersHumanOnly !== false) {
    return { ok: false, reason: 'worker-needs-human' };
  }
  return { ok: true };
}
