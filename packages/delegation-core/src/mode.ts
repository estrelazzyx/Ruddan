/**
 * 运行模式的宽严次序（FR-PRM-01）。只用来比较和取上限，不决定界面上展示哪几档（DP-3）。
 *
 * 模式有哪些取值以契约（`@marina/contracts`）为准；宽严次序只在这里有，契约不规定次序。
 */
import type { PermissionMode } from '@marina/contracts';

export type { PermissionMode };

/** 从严到宽。 */
export const MODE_LADDER = ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as const satisfies readonly PermissionMode[];

// 契约里新增一个模式、而次序表没把它排进去时，这一行编译不过。
const LADDER_RANKS_EVERY_MODE: [Exclude<PermissionMode, (typeof MODE_LADDER)[number]>] extends [never] ? true : never = true;
void LADDER_RANKS_EVERY_MODE;

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (MODE_LADDER as readonly string[]).includes(value);
}

/** 越小越严。 */
export function modeRank(mode: PermissionMode): number {
  return MODE_LADDER.indexOf(mode);
}

/** 取更严的那个。子智能体、跨环境的工作都不能比上游更宽。 */
export function stricter(a: PermissionMode, b: PermissionMode): PermissionMode {
  return modeRank(a) <= modeRank(b) ? a : b;
}

export function assertMode(value: unknown, name: string): PermissionMode {
  if (!isPermissionMode(value)) throw new TypeError(`${name}不是有效的运行模式：${String(value)}`);
  return value;
}
