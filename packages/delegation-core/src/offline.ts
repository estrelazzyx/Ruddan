// FR-ORG-15。浏览器和主机共享的离线队列，不依赖 Node 或任何存储实现。
import type { Localized } from './i18n.ts';
import type { Actor } from './task.ts';

export interface DispatchRequest {
  id: string;
  environmentId: string;
  projectId: string;
  prompt: string;
}

export type DispatchResult =
  | { status: 'sent'; request: DispatchRequest }
  | { status: 'queued'; request: DispatchRequest; reply: Localized; alternatives: string[] };

export const OFFLINE_REPLY: Localized = {
  zh: '该环境离线，任务已排队',
  en: 'That environment is offline; the task is queued',
};

export interface OfflineDispatcherOptions {
  isOnline: (environmentId: string) => boolean;
  /** 还有哪些在线的环境能接这件事。 */
  alternativesFor?: (request: DispatchRequest) => string[];
}

/** 校验恢复的数据，避免一个坏条目让另一环境的任务消失或转给错误的主机。 */
function copyRequest(input: DispatchRequest): DispatchRequest {
  const { id, environmentId, projectId, prompt } = input;
  if (![id, environmentId, projectId, prompt].every(field => typeof field === 'string' && field.trim())) {
    throw new TypeError('派活需要完整的任务标识、目标环境、项目和内容');
  }
  return { id, environmentId, projectId, prompt };
}

/** 只管理尚未交给发送方的任务。实际投递后，由调用方按同一个任务标识记录回执。 */
export class OfflineDispatcher {
  private pending = new Map<string, DispatchRequest>();
  private readonly isOnline: (environmentId: string) => boolean;
  private readonly alternativesFor: (request: DispatchRequest) => string[];

  constructor(options: OfflineDispatcherOptions) {
    this.isOnline = options.isOnline;
    this.alternativesFor = options.alternativesFor ?? (() => []);
  }

  /** 调用方先按项目、链接和权限筛选。这里再核对在线状态，不把旧备选当作当前授权。 */
  private alternatives(request: DispatchRequest): string[] {
    const choices = this.alternativesFor({ ...request });
    return [...new Set(choices)].filter(id => typeof id === 'string' && id.trim() &&
      id !== request.environmentId && this.isOnline(id));
  }

  dispatch(input: DispatchRequest): DispatchResult {
    const request = copyRequest(input);
    const { id, environmentId } = request;
    const previous = this.pending.get(id);
    if (previous && (previous.environmentId !== environmentId || previous.projectId !== request.projectId ||
        previous.prompt !== request.prompt)) {
      throw new TypeError('派活标识已用于另一项排队任务');
    }
    const online = this.isOnline(environmentId);
    // 主机刚恢复，先排入的任务可能还没交给调用方。重投或新任务都不能抢先发送。
    if (online && !previous && !this.hasPending(environmentId)) return { status: 'sent', request };
    const alternatives = this.alternatives(request);
    if (!previous) this.pending.set(id, request);
    return {
      status: 'queued',
      request: { ...request },
      reply: online ? { zh: '任务已排队，等待按顺序发送', en: 'Queued for delivery in order' } : { ...OFFLINE_REPLY },
      alternatives,
    };
  }

  private hasPending(environmentId: string): boolean {
    for (const request of this.pending.values()) if (request.environmentId === environmentId) return true;
    return false;
  }

  /** 在线时按先后顺序交给发送方。提前调用或重复收到离线通知都不会清空队列。 */
  release(environmentId: string): DispatchRequest[] {
    if (!this.isOnline(environmentId)) return [];
    const batch: DispatchRequest[] = [];
    for (const request of this.pending.values()) {
      if (request.environmentId !== environmentId) continue;
      this.pending.delete(request.id);
      batch.push({ ...request });
    }
    return batch;
  }

  queued(environmentId: string): readonly DispatchRequest[] {
    const items: DispatchRequest[] = [];
    for (const request of this.pending.values()) {
      if (request.environmentId === environmentId) items.push({ ...request });
    }
    return items;
  }

  /** 仅移动队列中的一份任务，追加到新环境队尾。传入原目标以拒绝过时的选择。 */
  reroute(requestId: string, from: string, to: string, actor: Actor): boolean {
    const request = this.pending.get(requestId);
    if (!request || request.environmentId !== from || actor.kind !== 'human' || !actor.deviceId.trim()) return false;
    if (!this.alternatives(request).includes(to)) return false;
    this.pending.delete(requestId);
    this.pending.set(requestId, { ...request, environmentId: to });
    return true;
  }

  cancel(requestId: string): boolean {
    return this.pending.delete(requestId);
  }

  /** 持久化由调用方负责。快照不保留在线状态或备选名单，恢复后须重新核对。 */
  snapshot(): DispatchRequest[] {
    return Array.from(this.pending.values(), request => ({ ...request }));
  }

  restore(snapshot: readonly DispatchRequest[]): void {
    if (!Array.isArray(snapshot)) throw new TypeError('派活队列格式不正确');
    const next = new Map<string, DispatchRequest>();
    for (const item of snapshot) {
      const request = copyRequest(item);
      if (next.has(request.id)) throw new TypeError('恢复队列含有重复的派活标识');
      next.set(request.id, request);
    }
    this.pending = next;
  }
}
