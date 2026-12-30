/**
 * 完成门（FR-INB-10）：一个线程要算“完成”，得同时满足两件事——回合结束了，
 * 并且没有未关闭的 PR、没有运行中的子智能体。
 * 回合结束时还有阻塞，完成就先悬着，等最后一个阻塞解除才真正完成；中间线程又开始干活，悬着的完成作废。
 */

export type BlockerKind = 'pullRequest' | 'subAgent';

export interface Blocker {
  kind: BlockerKind;
  /** PR 的标识，或子智能体的标识。 */
  id: string;
}

export type TurnEndVerdict = { completed: true } | { completed: false; blockers: Blocker[] };

/** 只在内存里：运行中的子智能体随服务进程一起消失，未关闭的 PR 由编排器从代码托管平台同步过来。 */
export class CompletionGate {
  private readonly blockers = new Map<string, Map<string, Blocker>>();
  private readonly pending = new Set<string>();

  blockersOf(threadId: string): Blocker[] {
    return [...(this.blockers.get(threadId)?.values() ?? [])];
  }

  /** 用一份最新的阻塞清单替换旧的。线程的回合早已结束、而这次恰好清空了阻塞时返回 true。 */
  setBlockers(threadId: string, blockers: readonly Blocker[]): boolean {
    this.blockers.set(
      threadId,
      new Map(blockers.map((blocker) => [`${blocker.kind}:${blocker.id}`, blocker])),
    );
    return this.settle(threadId);
  }

  /** 回合结束了。此刻没有阻塞才算完成；还有阻塞就先悬着。 */
  onTurnEnd(threadId: string): TurnEndVerdict {
    const blockers = this.blockersOf(threadId);
    if (blockers.length > 0) {
      this.pending.add(threadId);
      return { completed: false, blockers };
    }
    this.pending.delete(threadId);
    return { completed: true };
  }

  /** 线程又开始干活了：之前悬着的完成作废，它已经不是“结束”状态。 */
  onTurnStart(threadId: string): void {
    this.pending.delete(threadId);
  }

  /** 一个阻塞解除了。这是最后一个、并且线程的回合早已结束时返回 true：此刻才真正完成。 */
  onBlockerCleared(threadId: string, blocker: Blocker): boolean {
    this.blockers.get(threadId)?.delete(`${blocker.kind}:${blocker.id}`);
    return this.settle(threadId);
  }

  forget(threadId: string): void {
    this.blockers.delete(threadId);
    this.pending.delete(threadId);
  }

  isPendingCompletion(threadId: string): boolean {
    return this.pending.has(threadId);
  }

  private settle(threadId: string): boolean {
    if ((this.blockers.get(threadId)?.size ?? 0) > 0) return false;
    this.blockers.delete(threadId);
    if (!this.pending.has(threadId)) return false;
    this.pending.delete(threadId);
    return true;
  }
}

/** 给人看的一句话：还差什么才算完成。 */
export function describeBlockers(blockers: readonly Blocker[]): string {
  const pullRequests = blockers.filter((blocker) => blocker.kind === 'pullRequest').length;
  const subAgents = blockers.filter((blocker) => blocker.kind === 'subAgent').length;
  const parts: string[] = [];
  if (pullRequests > 0) parts.push(`${pullRequests} 个未关闭的 PR`);
  if (subAgents > 0) parts.push(`${subAgents} 个运行中的子智能体`);
  return parts.join('、');
}
