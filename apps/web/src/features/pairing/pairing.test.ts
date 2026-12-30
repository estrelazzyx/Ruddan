/**
 * 「共享与访问」的测试：角色预设、配对链接、批准与拒绝、作用域只能收窄、吊销、访客链接。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSeedWorld } from '../../lib/stub/world.ts';
import { createTestContext } from '../../lib/stub/testKit.ts';
import { TransportError, type StubMethods } from '../../lib/transport.ts';
import { baseFromLocation, extrasOf, formatCode, guestLink, isLoopbackHost, pairingLink, roleOfScopes, scopesFor } from './scopes.ts';
import { createPairingStub } from './stub.ts';

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

function setup() {
  const world = createSeedWorld(NOW);
  const { ctx, setNow } = createTestContext(world, NOW);
  // 固定的随机数：生成的配对码与令牌可以断言。
  let seed = 0;
  const randomBytes = (count: number): Uint8Array => Uint8Array.from({ length: count }, () => (seed = (seed + 7) % 256));
  const stubs: Partial<StubMethods> = createPairingStub(world, { randomBytes });
  const call = async <M extends keyof StubMethods>(method: M, params: unknown) => {
    const handler = stubs[method] as ((p: unknown, c: typeof ctx) => unknown) | undefined;
    if (!handler) throw new Error(`打桩缺少方法：${String(method)}`);
    return handler(params, ctx);
  };
  return { world, ctx, setNow, call };
}

test('三个角色的作用域预设与服务端一致，单独勾选的作用域会并进去（FR-RMT-19）', () => {
  assert.deepEqual(scopesFor('viewer', []), ['env:read', 'thread:read']);
  assert.deepEqual(scopesFor('responder', []), ['env:read', 'thread:read', 'thread:write']);
  assert.deepEqual(scopesFor('controller', []), ['env:read', 'provider:read', 'thread:read', 'thread:write', 'terminal:operate']);
  assert.deepEqual(scopesFor('viewer', ['guest:create', 'thread:read']), ['env:read', 'thread:read', 'guest:create']);
  assert.deepEqual(extrasOf(['env:read', 'thread:read', 'settings:write']), ['settings:write']);
  assert.equal(roleOfScopes(['thread:write', 'env:read', 'thread:read']), 'responder');
  assert.equal(roleOfScopes(['env:read', 'thread:read', 'settings:write']), null);
});

test('配对链接只把配对码放在片段里，丢掉起始地址里原有的查询串（FR-RMT-04）', () => {
  const link = pairingLink('http://192.168.1.5:47100/?token=不该带上#pair=旧的', 'ABCDE-FGH23');
  assert.ok(link);
  const parsed = new URL(link);
  assert.equal(parsed.hash, '#pair=ABCDE-FGH23');
  assert.equal(parsed.search, '', '起始地址里的查询串不该被带进配对链接');
  assert.equal(parsed.pathname, '/');
  assert.equal(parsed.host, '192.168.1.5:47100');
  // 不是 http(s)、带着用户名密码的起始地址一律不认，宁可不生成链接。
  assert.equal(pairingLink('javascript:alert(1)', 'ABCDE-FGH23'), null);
  assert.equal(pairingLink('ftp://host/', 'ABCDE-FGH23'), null);
  assert.equal(pairingLink('http://user:pass@host/', 'ABCDE-FGH23'), null);
  assert.equal(pairingLink('not a url', 'ABCDE-FGH23'), null);
  assert.equal(pairingLink('http://host/', '带空格 的码'), null);
});

test('访客链接同样只把令牌放在片段里（FR-RMT-10）', () => {
  const link = guestLink('https://example.invalid/marina/?x=1', 'abc_-123');
  assert.ok(link);
  const parsed = new URL(link);
  assert.equal(parsed.hash, '#guest=abc_-123');
  assert.equal(parsed.pathname, '/marina/');
  assert.equal(parsed.search, '');
  assert.equal(guestLink('file:///tmp/', 'abc'), null);
});

test('配对码分两段显示；起始地址是回环地址时如实标出来', () => {
  assert.equal(formatCode('abcde-fgh2j'), 'ABCDE-FGH2J');
  assert.equal(formatCode('ABCDEFGH2J'), 'ABCDE-FGH2J');
  assert.equal(formatCode('短'), '短');
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('192.168.1.5'), false);
  const local = baseFromLocation('http://127.0.0.1:47100/#/settings/pairing');
  assert.deepEqual(local, { base: 'http://127.0.0.1:47100/', loopback: true });
  const lan = baseFromLocation('http://192.168.1.5:47100/#/inbox');
  assert.deepEqual(lan, { base: 'http://192.168.1.5:47100/', loopback: false });
  assert.equal(baseFromLocation('about:blank'), null);
});

test('生成配对码：默认是“可回复”，10 分钟内有效，只能用一次（FR-RMT-04）', async () => {
  const h = setup();
  const grant = (await h.call('env.pair.create', { baseUrl: 'http://192.168.1.5:47100/' })) as {
    code: string; url: string | null; expiresAt: number; scopes: string[]; role: string; requireApproval: boolean;
  };
  assert.match(grant.code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.match(grant.code, /^[0-9A-Z-]*$/, '配对码只用大写字母、数字与连字符');
  for (const letter of 'ILOU') assert.ok(!grant.code.includes(letter), `配对码里不该有容易看错的 ${letter}`);
  assert.equal(grant.url, `http://192.168.1.5:47100/#pair=${grant.code}`);
  assert.equal(grant.expiresAt, NOW + 10 * MINUTE);
  assert.deepEqual(grant.scopes, ['env:read', 'thread:read', 'thread:write']);
  assert.equal(grant.role, 'responder');
  assert.equal(grant.requireApproval, false);
  // 不给起始地址就没有链接，只给配对码。
  const bare = (await h.call('env.pair.create', { role: 'viewer', requireApproval: true })) as { url: string | null; role: string; requireApproval: boolean };
  assert.equal(bare.url, null);
  assert.equal(bare.role, 'viewer');
  assert.equal(bare.requireApproval, true);
});

test('待审批的设备：批准之后才能用；不在等待批准的设备再批准会被拒绝（FR-RMT-12）', async () => {
  const h = setup();
  assert.equal(h.world.devices.find((device) => device.id === 'dev-tablet')?.state, 'pending');
  const approved = (await h.call('session.approveDevice', { deviceId: 'dev-tablet' })) as { device: { state: string } };
  assert.equal(approved.device.state, 'active');
  await assert.rejects(h.call('session.approveDevice', { deviceId: 'dev-tablet' }), { code: 'not_pending' });
  await assert.rejects(h.call('session.approveDevice', { deviceId: 'no-such' }), { code: 'not_found' });
});

test('拒绝一台待审批的设备：它被标记为已取消配对，不会留下任何会话（FR-RMT-12）', async () => {
  const h = setup();
  await h.call('session.rejectDevice', { deviceId: 'dev-tablet' });
  const tablet = h.world.devices.find((device) => device.id === 'dev-tablet');
  assert.equal(tablet?.state, 'revoked');
  assert.equal(tablet?.revokedAt, NOW);
  await assert.rejects(h.call('session.rejectDevice', { deviceId: 'dev-tablet' }), { code: 'not_pending' });
});

test('调整作用域只能在配对时授予的范围内，要放大只能重新配对；它的会话立刻跟着变（FR-RMT-05、19）', async () => {
  const h = setup();
  const narrowed = (await h.call('session.updateDevice', { deviceId: 'dev-phone', scopes: ['env:read', 'thread:read'] })) as {
    device: { scopes: string[]; grantedScopes: string[] };
  };
  assert.deepEqual(narrowed.device.scopes, ['env:read', 'thread:read']);
  assert.deepEqual(narrowed.device.grantedScopes, ['env:read', 'thread:read', 'thread:write'], '授予范围是上限，不因收窄而变小');
  assert.deepEqual(h.world.sessions.find((session) => session.id === 'ses-phone')?.scopes, ['env:read', 'thread:read']);
  await assert.rejects(
    h.call('session.updateDevice', { deviceId: 'dev-phone', scopes: ['env:read', 'thread:read', 'thread:write', 'terminal:operate'] }),
    { code: 'scope_escalation' },
  );
  // 换成比配对时更大的角色同样不行。
  await assert.rejects(h.call('session.updateDevice', { deviceId: 'dev-phone', role: 'controller' }), { code: 'scope_escalation' });
  await assert.rejects(h.call('session.updateDevice', { deviceId: 'dev-laptop', scopes: [] }), { code: 'session_revoked' });
});

test('取消配对一台设备：它的会话一起断开（FR-RMT-09）', async () => {
  const h = setup();
  const accepted = (await h.call('session.revokeDevice', { deviceId: 'dev-phone' })) as { accepted: boolean };
  assert.equal(accepted.accepted, true);
  const phone = h.world.devices.find((device) => device.id === 'dev-phone');
  assert.equal(phone?.state, 'revoked');
  assert.equal(phone?.revokedAt, NOW);
  assert.equal(h.world.sessions.find((session) => session.id === 'ses-phone')?.revokedAt, NOW);
  // 访客链接不属于这台设备，不受影响。
  assert.equal(h.world.sessions.find((session) => session.id === 'ses-guest-1')?.revokedAt, null);
  await assert.rejects(h.call('session.revokeDevice', { deviceId: 'no-such' }), { code: 'not_found' });
});

test('全部吊销：所有设备取消配对、所有会话断开、没用掉的配对码作废；再调用是幂等的（FR-RMT-09）', async () => {
  const h = setup();
  await h.call('env.pair.create', {});
  await h.call('session.revokeAll', {});
  assert.ok(h.world.devices.every((device) => device.state === 'revoked' && device.revokedAt !== null));
  assert.ok(h.world.sessions.every((session) => session.revokedAt === NOW));
  await h.call('session.revokeAll', {});
  assert.ok(h.world.sessions.every((session) => session.revokedAt === NOW), '重复吊销不改写原来的吊销时间');
});

test('只断开一个会话，设备本身仍然配对着（FR-RMT-09）', async () => {
  const h = setup();
  await h.call('session.revoke', { sessionId: 'ses-phone' });
  assert.equal(h.world.sessions.find((session) => session.id === 'ses-phone')?.revokedAt, NOW);
  assert.equal(h.world.devices.find((device) => device.id === 'dev-phone')?.state, 'active');
  await assert.rejects(h.call('session.revoke', { sessionId: 'no-such' }), { code: 'not_found' });
});

test('访客链接：只能读被分享的那一个线程，关闭分享即失效（FR-RMT-10）', async () => {
  const h = setup();
  const link = (await h.call('guest.create', { threadId: 'thr-login', ttlMs: 60 * MINUTE })) as {
    id: string; token: string; expiresAt: number; threadId: string;
  };
  assert.equal(link.threadId, 'thr-login');
  assert.equal(link.expiresAt, NOW + 60 * MINUTE);
  assert.ok(link.token.length >= 40, '令牌要有足够的随机长度');
  assert.match(link.token, /^[A-Za-z0-9_-]+$/, '令牌可以放进链接的片段里');
  const session = h.world.sessions.find((candidate) => candidate.id === link.id);
  assert.deepEqual(
    { kind: session?.kind, scopes: session?.scopes, thread: session?.guestThreadId, device: session?.deviceId },
    { kind: 'guest', scopes: ['thread:read'], thread: 'thr-login', device: null },
  );
  await assert.rejects(h.call('guest.create', { threadId: 'no-such' }), { code: 'not_found' });

  await h.call('guest.close', { id: link.id });
  assert.equal(h.world.sessions.find((candidate) => candidate.id === link.id)?.revokedAt, NOW);
  // 普通设备的会话不能当成访客链接关掉。
  await assert.rejects(h.call('guest.close', { id: 'ses-phone' }), { code: 'not_found' });
  await assert.rejects(h.call('guest.close', { id: 'no-such' }), (error: unknown) => error instanceof TransportError && error.code === 'not_found');
});

test('设备与会话的清单是快照：改清单不会动到打桩里的数据', async () => {
  const h = setup();
  const listing = (await h.call('session.list', {})) as { devices: { id: string; state: string }[]; sessions: { id: string }[] };
  assert.deepEqual(listing.devices.map((device) => device.id).sort(), ['dev-laptop', 'dev-phone', 'dev-tablet']);
  listing.devices[0]!.state = '篡改';
  listing.sessions.length = 0;
  assert.equal(h.world.devices.length, 3);
  assert.equal(h.world.sessions.length, 2);
});
