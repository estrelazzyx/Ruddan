/**
 * 环境链接、选主机与离线派活（FR-ENV-08、09；FR-ORG-15）。
 *
 * 环境之间可以建立「链接」：一个环境的智能体在另一个环境里工作，权限不得超过链接级别。
 * 向离线主机派活时即时回复「该环境离线，任务已排队」，并给出其他可选的环境；不能静默排队。
 */
import { randomBytes } from 'node:crypto';
import { assertMode, stricter } from './mode.ts';
import type { PermissionMode } from './mode.ts';

export interface EnvironmentLink {
  id: string;
  from: string;
  to: string;
  /** 在 to 环境里工作的权限上限。 */
  level: PermissionMode;
}

/** 环境之间的链接。 */
export class EnvironmentLinks {
  private readonly links = new Map<string, EnvironmentLink>();

  link(input: { id?: string; from: string; to: string; level: PermissionMode }): EnvironmentLink {
    const link: EnvironmentLink = {
      id: input.id ?? `link-${randomBytes(8).toString('hex')}`,
      from: input.from,
      to: input.to,
      level: assertMode(input.level, '环境链接的级别'),
    };
    this.links.set(link.id, link);
    return { ...link };
  }

  unlink(id: string): boolean {
    return this.links.delete(id);
  }

  has(from: string, to: string): boolean {
    return this.level(from, to) !== null;
  }

  /** from 到 to 的链接级别；没有链接返回 null。 */
  level(from: string, to: string): PermissionMode | null {
    const found = [...this.links.values()].filter((link) => link.from === from && link.to === to);
    // 有多条链接时取最严的。
    return found.length === 0 ? null : found.map((link) => link.level).reduce((a, b) => stricter(a, b));
  }

  /** 在 to 环境里能用的最宽模式：线程模式与链接级别取更严者。没有链接返回 null。 */
  ceiling(from: string, to: string, threadMode: PermissionMode): PermissionMode | null {
    const level = this.level(from, to);
    return level === null ? null : stricter(assertMode(threadMode, '线程的运行模式'), level);
  }
}

export interface EnvironmentInfo {
  id: string;
  online: boolean;
  /** 这个环境上有的项目。 */
  projects: readonly string[];
  /** 负载，越小越闲。省略时当作 0。 */
  load?: number;
}

export interface HostPreference {
  projectId: string;
  /** 主机的偏好顺序。 */
  preference: readonly string[];
  environments: readonly EnvironmentInfo[];
}

/**
 * 多个环境都有同一个项目时，为新线程选主机：偏好里排在前面的优先，跳过离线的；
 * 没有命中偏好的，选负载最低的。没有可用的返回 null。
 */
export function pickHost(options: HostPreference): string | null {
  const candidates = options.environments.filter(
    (environment) => environment.online && environment.projects.includes(options.projectId),
  );
  if (candidates.length === 0) return null;
  const rank = (environment: EnvironmentInfo): number => {
    const index = options.preference.indexOf(environment.id);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  };
  const ordered = [...candidates].sort(
    (a, b) => rank(a) - rank(b) || (a.load ?? 0) - (b.load ?? 0) || a.id.localeCompare(b.id),
  );
  return ordered[0]?.id ?? null;
}

export * from './offline.ts';
