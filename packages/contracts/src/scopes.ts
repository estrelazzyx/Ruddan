/**
 * 作用域与设备角色（FR-RMT-05、06、19）。
 * 每个远程调用都声明所需作用域，服务端逐个校验：通过套接字鉴权不等于放行所有方法。
 * 会话只能持有其授权范围的子集，而且只能收窄，不能放大。
 */

/**
 * 全部作用域。前五个是业务作用域；后四个是本机默认持有、远程设备必须显式授予的作用域：
 * 改设置、管理配对、建访客链接、配置中继，都不应该随着“能操作智能体”一起送出去。
 */
export const SCOPES = [
  'env:read',
  'provider:read',
  'thread:read',
  'thread:write',
  'terminal:operate',
  'settings:write',
  'session:manage',
  'guest:create',
  'relay:configure',
] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * 本机连接与“完全控制”角色共有的业务作用域。
 * 这五个值保持不变：远程鉴权包用它拼出本机连接的权限，各个驱动包也依赖它。
 */
export const LOCAL_SCOPES: readonly Scope[] = [
  'env:read',
  'provider:read',
  'thread:read',
  'thread:write',
  'terminal:operate',
];

/** 本机回环连接实际持有的全部作用域。远程监听上的连接永远不会拿到这一组。 */
export const LOCAL_CONNECTION_SCOPES: readonly Scope[] = SCOPES;

/** 设备角色是作用域的预设集合，用户可以逐项调整（FR-RMT-19）。 */
export const DEVICE_ROLES = ['viewer', 'responder', 'controller'] as const;
export type DeviceRole = (typeof DEVICE_ROLES)[number];

/** 管理配对与访客链接的作用域。不在任何角色预设里，要的话得在配对时显式授予。 */
export const MANAGEMENT_SCOPES: readonly Scope[] = ['session:manage', 'guest:create'];

/** 线程类命令里，哪一类需要“操作终端”的作用域。向会话写入输入属于操作终端。 */
export function hasAllScopes(have: readonly Scope[], need: readonly Scope[]): boolean {
  return need.every((scope) => have.includes(scope));
}

/** have 里缺了哪些 need，顺序按 need。用于拼出给人看的提示。 */
export function missingScopes(have: readonly Scope[], need: readonly Scope[]): Scope[] {
  return need.filter((scope) => !have.includes(scope));
}
