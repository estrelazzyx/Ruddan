import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LOCAL_SCOPES } from '@marina/contracts';
import { LOCAL_AUTH_SCOPES, requireScopes, roleScopes } from './scopes.ts';
import { AuthError, DEVICE_ROLES, type AuthScope, type Session } from './types.ts';

function fakeSession(scopes: readonly AuthScope[], guestThreadId: string | null = null): Session {
  return {
    id: 'session-1',
    kind: guestThreadId === null ? 'device' : 'guest',
    deviceId: guestThreadId === null ? 'device-1' : null,
    scopes,
    minTransport: 'loopback',
    tokenHash: 'hash',
    guestThreadId,
    createdAt: 0,
    lastActiveAt: 0,
    idleExpiresAt: Number.MAX_SAFE_INTEGER,
    revokedAt: null,
  };
}

function isForbidden(error: unknown): boolean {
  return error instanceof AuthError && error.code === 'forbidden';
}

describe('作用域工具（FR-RMT-05、06、19）', () => {
  it('三种设备角色都是契约作用域的子集，完全控制等于契约里的全部作用域', () => {
    for (const role of DEVICE_ROLES) {
      const scopes = roleScopes(role, LOCAL_AUTH_SCOPES);
      assert.equal(scopes.every((scope) => LOCAL_AUTH_SCOPES.includes(scope)), true);
      // 预设里不含管理类作用域：要给谁管理权，必须在配对时显式授予。
      assert.equal(scopes.includes('session:manage'), false);
    }
    assert.deepEqual(roleScopes('controller', LOCAL_AUTH_SCOPES), [...LOCAL_SCOPES]);
  });

  it('角色预设受上限约束：上限里没有的作用域不会被带进来', () => {
    const ceiling: readonly AuthScope[] = ['env:read'];
    assert.deepEqual(roleScopes('controller', ceiling), ['env:read']);
    assert.deepEqual(roleScopes('viewer', []), []);
  });

  it('requireScopes：持有全部所需作用域时通过', () => {
    requireScopes(fakeSession(['thread:read', 'thread:write']), ['thread:read']);
    requireScopes(fakeSession(['thread:read'], 'thread-1'), ['thread:read'], 'thread-1');
  });

  it('requireScopes 只报告缺失的作用域，不报告已经持有的', () => {
    assert.throws(
      () => requireScopes(fakeSession(['thread:read']), ['thread:read', 'thread:write']),
      (error: unknown) =>
        isForbidden(error) &&
        (error as AuthError).message.includes('thread:write') &&
        !(error as AuthError).message.includes('thread:read'),
    );
  });

  it('访客会话访问被分享线程以外的线程被拒（FR-RMT-10）', () => {
    assert.throws(
      () => requireScopes(fakeSession(['thread:read'], 'thread-1'), ['thread:read'], 'thread-2'),
      (error: unknown) => error instanceof AuthError && error.code === 'guest_restricted',
    );
  });

  it('已吊销的会话什么都做不了', () => {
    const revoked = { ...fakeSession(['thread:read']), revokedAt: 1 };
    assert.throws(
      () => requireScopes(revoked, ['thread:read']),
      (error: unknown) => error instanceof AuthError && error.code === 'session_revoked',
    );
  });
});
