import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProviderFinding, SessionInfo } from '../../lib/transport.ts';
import { providerCheck, providerSettingsLink } from './provider-checks.ts';

const binary = 'codex';
const path = '/opt/tools/codex';
const found: ProviderFinding = { binary, path, status: 'found', version: '1.2.3', loginState: 'unknown' };

it('FR-INS-08 自定义路径失效时保留独立的失败状态，并说明修改位置与恢复自动查找两种办法', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const invalid = providerCheck({ binary, path, status: 'overrideInvalid' }, locale);
    assert.equal(invalid.tone, 'danger');
    assert.equal(invalid.label, locale === 'en' ? 'Invalid custom path' : '自定义路径失效');
    assert.match(invalid.note!, locale === 'en' ? /Settings.*executable.*automatic/ : /主机设置.*可执行文件.*恢复自动/);
    const missing = providerCheck({ binary, status: 'notInstalled' }, locale);
    const shellOnly = providerCheck({ binary, path, status: 'notOnServicePath' }, locale);
    assert.equal(missing.tone, 'neutral');
    assert.equal(shellOnly.tone, 'warning');
    assert.match(shellOnly.note!, /PATH/);
    assert.equal(new Set([invalid.label, missing.label, shellOnly.label]).size, 3);
  }
});

it('FR-INS-08 标明有效的自定义路径和自动找到的程序，不把找到可执行文件当成已登录', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const custom = providerCheck({ ...found, customPath: true }, locale);
    const automatic = providerCheck(found, locale);
    assert.equal(custom.tone, 'success');
    assert.equal(automatic.tone, 'success');
    assert.match(custom.label, locale === 'en' ? /Custom path/ : /自定义路径/);
    assert.notEqual(custom.label, automatic.label);
    assert.equal(custom.note, automatic.note);
    assert.match(custom.note!, locale === 'en' ? /not checked/ : /未检查登录状态/);
  }
});

it('FR-INS-08 只有本机连接同时支持读取与设置程序路径时才提供设置入口', () => {
  const host = { kind: 'live', connectionState: 'online', session: null, supports: () => true } as const;
  const session: SessionInfo = {
    id: 'device', kind: 'device', deviceId: 'phone', guestThreadId: null, scopes: ['provider:read', 'settings:write'],
    createdAt: 0, lastActiveAt: 0, idleExpiresAt: 1000, revokedAt: null,
  };
  assert.equal(providerSettingsLink(host), '/settings?section=providers');
  const unavailable: Parameters<typeof providerSettingsLink>[0][] = [
    { ...host, kind: 'demo' }, { ...host, connectionState: 'offline' }, { ...host, connectionState: 'reconnecting' },
    { ...host, session: undefined }, { ...host, session }, { ...host, session: { ...session, kind: 'guest', guestThreadId: 'one' } },
    { ...host, supports: method => method !== 'provider.paths' }, { ...host, supports: method => method !== 'provider.setPath' },
  ];
  for (const connection of unavailable) assert.equal(providerSettingsLink(connection), null);
});
