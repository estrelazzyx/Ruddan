/**
 * 路由规划：一个环境有好几条路由时，这次先试哪条（FR-RMT-08）。
 *
 * - 先按优先级（人定的，或按类型的默认值：局域网、组网、SSH、公网），同一优先级里实测延迟小的在前。
 * - 刚失败过的路由先歇一会儿，让位给别的；连续失败歇得越久，有上限。
 *   歇着的那条不扔掉，排在最后：别的都不通时仍然拿它兜底。
 * - 用不了的（不合法、会降级）单独列出来并写明原因，不悄悄丢。
 *
 * 只做决定，不拨号。拨号与把结果记回来在 connector.ts。
 */
import type { MinTransport } from '@marina/contracts';
import { checkRoute, defaultPriority, wouldDowngrade } from './route.ts';
import type { Route } from './types.ts';

export type SkipReason = 'invalid' | 'downgrade';

export interface PlannedRoute {
  route: Route;
  /** 实际用的优先级：人定的，或按类型的默认值。 */
  priority: number;
  /** 最近一次连上用的时间；没连上过是 null。 */
  latencyMs: number | null;
  /** 歇到什么时候；不在歇是 null。 */
  quarantineUntil: number | null;
  consecutiveFailures: number;
}

export interface SkippedRoute {
  route: Route;
  reason: SkipReason;
  message: string;
}

export interface RoutePlan {
  /** 按顺序试这些。 */
  preferred: PlannedRoute[];
  /** 这些在歇：前面的都不通时再拿它们兜底，歇得最早结束的在前。 */
  fallback: PlannedRoute[];
  /** 这些不能用。 */
  skipped: SkippedRoute[];
}

export interface RoutePlannerOptions {
  now?: () => number;
  /** 第一次失败之后歇多久。默认 2 秒。 */
  quarantineBaseMs?: number;
  /** 歇多久的上限。默认 2 分钟。 */
  quarantineMaxMs?: number;
}

export interface RoutePlanner {
  plan(routes: readonly Route[], options?: { minTransport?: MinTransport }): RoutePlan;
  recordSuccess(routeId: string, latencyMs: number): void;
  recordFailure(routeId: string): void;
  note(routeId: string): RouteHealth | null;
  reset(routeId?: string): void;
}

/** 规划器对一条路由的印象。给诊断用：为什么这条路由排在后面。 */
export interface RouteHealth {
  latencyMs: number | null;
  quarantineUntil: number | null;
  consecutiveFailures: number;
  lastFailureAt: number | null;
}

interface Note {
  latencyMs: number | null;
  quarantineUntil: number | null;
  consecutiveFailures: number;
  lastFailureAt: number | null;
}

export function createRoutePlanner(options: RoutePlannerOptions = {}): RoutePlanner {
  const now = options.now ?? Date.now;
  const baseMs = options.quarantineBaseMs ?? 2_000;
  const maxMs = options.quarantineMaxMs ?? 120_000;
  const notes = new Map<string, Note>();
  /** 记下每条路由第一次出现的顺序，做最后的稳定排序。 */
  const seen = new Map<string, number>();

  const noteOf = (route: Route): Note => {
    let note = notes.get(route.id);
    if (note === undefined) {
      note = { latencyMs: null, quarantineUntil: null, consecutiveFailures: 0, lastFailureAt: null };
      notes.set(route.id, note);
    }
    if (!seen.has(route.id)) seen.set(route.id, seen.size);
    return note;
  };

  const plannedOf = (route: Route): PlannedRoute => {
    const note = noteOf(route);
    return {
      route,
      priority: route.priority ?? defaultPriority(route.kind),
      latencyMs: note.latencyMs,
      quarantineUntil: note.quarantineUntil,
      consecutiveFailures: note.consecutiveFailures,
    };
  };

  const byOrder = (a: PlannedRoute, b: PlannedRoute): number => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    // 没测过的排在测过的后面：有数的先比数。
    if (a.latencyMs === null || b.latencyMs === null) {
      if (a.latencyMs !== b.latencyMs) return a.latencyMs === null ? 1 : -1;
    } else if (a.latencyMs !== b.latencyMs) {
      return a.latencyMs - b.latencyMs;
    }
    return (seen.get(a.route.id) ?? 0) - (seen.get(b.route.id) ?? 0);
  };

  return {
    plan(routes, planOptions = {}) {
      const preferred: PlannedRoute[] = [];
      const fallback: PlannedRoute[] = [];
      const skipped: SkippedRoute[] = [];
      const at = now();
      for (const route of routes) {
        const check = checkRoute(route);
        if (!check.ok) {
          skipped.push({ route, reason: 'invalid', message: check.message });
          continue;
        }
        if (planOptions.minTransport !== undefined && wouldDowngrade(route, planOptions.minTransport)) {
          skipped.push({
            route,
            reason: 'downgrade',
            message: '这个设备是经 HTTPS 配对的，不走明文通道（FR-SEC-07）',
          });
          continue;
        }
        const planned = plannedOf(route);
        if (planned.quarantineUntil !== null && planned.quarantineUntil > at) fallback.push(planned);
        else preferred.push(planned);
      }
      preferred.sort(byOrder);
      // 歇得最早结束的在前：真要兜底时先轮到它。
      fallback.sort((a, b) => (a.quarantineUntil ?? 0) - (b.quarantineUntil ?? 0) || byOrder(a, b));
      return { preferred, fallback, skipped };
    },

    recordSuccess(routeId, latencyMs) {
      notes.set(routeId, { latencyMs, quarantineUntil: null, consecutiveFailures: 0, lastFailureAt: null });
      if (!seen.has(routeId)) seen.set(routeId, seen.size);
    },

    recordFailure(routeId) {
      const note: Note = notes.get(routeId) ?? {
        latencyMs: null,
        quarantineUntil: null,
        consecutiveFailures: 0,
        lastFailureAt: null,
      };
      const failures = note.consecutiveFailures + 1;
      const at = now();
      // 指数增长、封顶。歇的时间从这次失败算起。
      const hold = Math.min(maxMs, baseMs * 2 ** (failures - 1));
      notes.set(routeId, {
        latencyMs: note.latencyMs,
        quarantineUntil: at + hold,
        consecutiveFailures: failures,
        lastFailureAt: at,
      });
    },

    note: (routeId) => notes.get(routeId) ?? null,

    reset(routeId) {
      if (routeId === undefined) {
        notes.clear();
        seen.clear();
        return;
      }
      notes.delete(routeId);
      seen.delete(routeId);
    },
  };
}
