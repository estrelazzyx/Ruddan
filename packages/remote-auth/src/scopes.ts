import { LOCAL_CONNECTION_SCOPES, LOCAL_SCOPES, MANAGEMENT_SCOPES as CONTRACT_MANAGEMENT_SCOPES, type Scope } from '@marina/contracts';
import { AuthError, type DeviceRole } from './types.ts';

/** 管理类作用域，取自契约。只有本机连接或持有它们的会话才能签发配对码、管理设备、创建访客链接。 */
export const MANAGEMENT_SCOPES: readonly Scope[] = CONTRACT_MANAGEMENT_SCOPES;

/** 本机回环连接持有的全部作用域（契约的 LOCAL_CONNECTION_SCOPES）。 */
export const LOCAL_AUTH_SCOPES: readonly Scope[] = LOCAL_CONNECTION_SCOPES;

/** 设备角色是作用域的预设集合（FR-RMT-19）。管理类作用域不在预设里，要的话得在配对时显式授予。 */
export const ROLE_PRESETS: Readonly<Record<DeviceRole, readonly Scope[]>> = {
  viewer: ['env:read', 'thread:read'],
  responder: ['env:read', 'thread:read', 'thread:write'],
  controller: LOCAL_SCOPES,
};

/** 去重并保持先后顺序。 */
export function dedupeScopes(scopes: readonly Scope[]): Scope[] {
  const out: Scope[] = [];
  for (const scope of scopes) {
    if (!out.includes(scope)) out.push(scope);
  }
  return out;
}

/** inner 是否是 outer 的子集。 */
export function isSubset(inner: readonly Scope[], outer: readonly Scope[]): boolean {
  return inner.every((scope) => outer.includes(scope));
}

/** 按角色预设取作用域，并限制在上限之内。 */
export function roleScopes(role: DeviceRole, ceiling: readonly Scope[]): Scope[] {
  return dedupeScopes(ROLE_PRESETS[role].filter((scope) => ceiling.includes(scope)));
}

/** have 里缺了哪些 need，顺序按 need。 */
export function missingScopes(have: readonly Scope[], need: readonly Scope[]): Scope[] {
  return need.filter((scope) => !have.includes(scope));
}

/** requireScopes 需要的那几个字段。存储里的会话记录与对外的会话视图都满足它。 */
export interface ScopeBearer {
  revokedAt: number | null;
  kind: 'device' | 'guest';
  guestThreadId: string | null;
  scopes: readonly Scope[];
}

/**
 * 逐个方法的访问控制（FR-RMT-06）：通过套接字鉴权不等于放行所有方法。
 * 访客会话只能读被分享的那一个线程（FR-RMT-10）。
 * 传进来的可以是 redeemTicket 返回的会话视图，也可以是存储里的记录。
 */
export function requireScopes(session: ScopeBearer, need: readonly Scope[], threadId?: string): void {
  if (session.revokedAt !== null) throw new AuthError('session_revoked', '会话已被吊销');
  if (session.kind === 'guest' && threadId !== undefined && threadId !== session.guestThreadId) {
    throw new AuthError('guest_restricted', '访客链接只能查看被分享的那个线程');
  }
  const missing = missingScopes(session.scopes, need);
  if (missing.length > 0) throw new AuthError('forbidden', `缺少作用域：${missing.join('、')}`);
}
