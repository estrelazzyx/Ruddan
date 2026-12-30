/**
 * 存储记录到契约线上视图的转换。
 * 契约的 DeviceInfo、SessionInfo 里没有令牌哈希、配对码哈希、认领凭据哈希，也没有设备公钥：
 * 服务端把这里的返回值直接当 RPC 结果发出去即可，不需要再挑字段。
 */
import type { DeviceInfo, SessionInfo } from '@marina/contracts';
import type { Device, Session } from './types.ts';

export function deviceView(device: Device): DeviceInfo {
  return {
    id: device.id,
    name: device.name,
    role: device.role,
    grantedScopes: [...device.grantedScopes],
    scopes: [...device.scopes],
    state: device.state,
    minTransport: device.minTransport,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt,
  };
}

export function sessionView(session: Session): SessionInfo {
  return {
    id: session.id,
    kind: session.kind,
    deviceId: session.deviceId,
    scopes: [...session.scopes],
    guestThreadId: session.guestThreadId,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    idleExpiresAt: session.idleExpiresAt,
    revokedAt: session.revokedAt,
  };
}
