import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  AuthError,
  type AuthErrorCode,
  type AuthScope,
  type DeviceInfo,
  type Issuer,
  type ProofInput,
  type ProofVerifier,
  type RevocationEvent,
  type SecretHasher,
  type TicketCodec,
  type TransportFacts,
  type TransportGuard,
} from './types.ts';
import { createMemoryStore } from './store.ts';
import { createAuthService, formatPairingCode, normalizePairingCode } from './service.ts';
import { requireScopes } from './scopes.ts';

const LOCAL: Issuer = { kind: 'local' };
const LOOPBACK: TransportFacts = { loopback: true, tls: false };
const LAN: TransportFacts = { loopback: false, tls: false };
const TLS: TransportFacts = { loopback: false, tls: true };
const PROOF_TTL_MS = 60_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const secrets: SecretHasher = {
  hashSecret: (value) => createHash('sha256').update(value).digest('hex'),
  constantTimeEqual: equal,
};

function sign(publicKey: string, sessionId: string, proof: { nonce: string; issuedAt: number }): string {
  return createHmac('sha256', publicKey).update(`${sessionId}.${proof.nonce}.${proof.issuedAt}`).digest('base64url');
}

/** 测试用的证明校验：用「以公钥为密钥的 HMAC」代替真实签名。它只用来验证状态机，不验证密码学本身。 */
const proofs: ProofVerifier = {
  verifyProof: ({ publicKey, sessionId, nonce, issuedAt, signature, now }) => {
    if (Math.abs(now - issuedAt) > PROOF_TTL_MS) return 'proof_expired';
    return equal(sign(publicKey, sessionId, { nonce, issuedAt }), signature) ? null : 'invalid_signature';
  },
};

/** 测试用的票据编解码：JSON 加 HMAC，任何篡改都会让校验失败。 */
function fakeTickets(clock: () => number): TicketCodec {
  const mac = (body: string): string => createHmac('sha256', 'ticket-key').update(body).digest('base64url');
  return {
    issue: (claims, ttlMs) => {
      const body = Buffer.from(JSON.stringify({ ...claims, exp: clock() + ttlMs })).toString('base64url');
      return `${body}.${mac(body)}`;
    },
    redeem: (token) => {
      const dot = token.indexOf('.');
      if (dot === -1) return null;
      const body = token.slice(0, dot);
      if (!equal(mac(body), token.slice(dot + 1))) return null;
      try {
        return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
      } catch {
        return null;
      }
    },
  };
}

/** 与需求一致的通道守卫：经 TLS 配对的会话不得降级到非回环的明文通道。 */
const transport: TransportGuard = {
  check: (session, actual) => (session.minTransport === 'tls' && !actual.tls && !actual.loopback ? 'downgrade' : null),
};

interface Fixture {
  service: ReturnType<typeof createAuthService>;
  store: ReturnType<typeof createMemoryStore>;
  now(): number;
  advance(ms: number): void;
}

/** fixedByte 用来得到确定的配对码（例如全是 0）；不传就是真随机。 */
function setup(fixedByte?: number): Fixture {
  let at = 1_760_000_000_000;
  const store = createMemoryStore();
  const service = createAuthService({
    store,
    secrets,
    proofs,
    tickets: fakeTickets(() => at),
    transport,
    randomBytes: (count) => {
      if (fixedByte === undefined) return new Uint8Array(randomBytes(count));
      return new Uint8Array(count).fill(fixedByte);
    },
    now: () => at,
  });
  return {
    service,
    store,
    now: () => at,
    advance: (ms) => {
      at += ms;
    },
  };
}

interface Paired {
  publicKey: string;
  token: string;
}

interface PairOptions {
  scopes?: readonly AuthScope[];
  requireApproval?: boolean;
}

/** 配对一台设备，默认在局域网明文通道上、角色为「可回复」。 */
function pair(fixture: Fixture, facts: TransportFacts = LAN, options: PairOptions = {}): Paired {
  const grant = fixture.service.createPairingCode({
    issuer: LOCAL,
    scopes: options.scopes,
    requireApproval: options.requireApproval,
  });
  const publicKey = `key-${grant.id}`;
  const result = fixture.service.redeemPairingCode({ code: grant.code, device: { name: '我的手机', publicKey }, facts });
  if (result.session === null || result.token === null) throw new Error('这个用例里配对应直接建立会话');
  return { publicKey, token: result.token };
}

function asSession(sessionId: string): Issuer {
  return { kind: 'session', sessionId };
}

function authenticate(fixture: Fixture, paired: Paired, facts: TransportFacts = LAN): string {
  return fixture.service.authenticate({ token: paired.token, facts }).id;
}

/** 用正确的设备证明换一张票据。 */
function ticketFor(
  fixture: Fixture,
  paired: Paired,
  options: { nonce?: string; issuedAt?: number; key?: string; facts?: TransportFacts } = {},
): string {
  const facts = options.facts ?? LAN;
  const nonce = options.nonce ?? randomBytes(16).toString('base64url');
  const issuedAt = options.issuedAt ?? fixture.now();
  const sessionId = authenticate(fixture, paired, facts);
  const proof: ProofInput = { nonce, issuedAt, signature: sign(options.key ?? paired.publicKey, sessionId, { nonce, issuedAt }) };
  return fixture.service.issueTicket({ token: paired.token, facts, proof }).ticket;
}

/** 断言调用以指定的错误码失败，并且错误信息里不含任何秘密。 */
function failsWith(run: () => unknown, code: AuthErrorCode, forbidden: readonly string[] = []): void {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof AuthError, `应当抛出 AuthError，实际是 ${String(error)}`);
    assert.equal(error.code, code);
    for (const secret of forbidden) {
      assert.equal(error.message.includes(secret), false, '错误信息里不得出现秘密');
    }
    return;
  }
  throw new Error(`应当以 ${code} 失败，实际成功了`);
}

function deviceInState(fixture: Fixture, state: DeviceInfo['state']): DeviceInfo {
  const device = fixture.service.listDevices().find((candidate) => candidate.state === state);
  if (device === undefined) throw new Error(`应当有一台状态为 ${state} 的设备`);
  return device;
}

describe('作用域：只收窄，不放大（FR-RMT-05、06、19）', () => {
  it('配对码只能授予签发者自己持有的作用域', () => {
    const f = setup();
    const manager = pair(f, LAN, { scopes: ['thread:read', 'session:manage'] });
    const issuer = asSession(authenticate(f, manager));
    // 这台设备只有读权限加管理权：它签不出带写权限的配对码。
    failsWith(() => f.service.createPairingCode({ issuer, scopes: ['thread:read', 'thread:write'] }), 'scope_escalation');
    // 它自己持有的子集可以。
    assert.deepEqual(f.service.createPairingCode({ issuer, scopes: ['thread:read'] }).scopes, ['thread:read']);
    // 没有管理权的会话连配对码都不能签。
    const plain = pair(f);
    failsWith(() => f.service.createPairingCode({ issuer: asSession(authenticate(f, plain)) }), 'forbidden');
  });

  it('会话作用域只能收窄：放大被拒绝', () => {
    const f = setup();
    const paired = pair(f);
    const sessionId = authenticate(f, paired);
    const narrowed = f.service.narrowSession({ sessionId, scopes: ['thread:read', 'env:read'], by: asSession(sessionId) });
    assert.deepEqual(narrowed.scopes, ['thread:read', 'env:read']);
    failsWith(
      () => f.service.narrowSession({ sessionId, scopes: ['thread:read', 'env:read', 'thread:write'], by: asSession(sessionId) }),
      'scope_escalation',
    );
    // 别的会话不能替它调整，除非持有管理权。
    const other = pair(f);
    failsWith(() => f.service.narrowSession({ sessionId, scopes: ['thread:read'], by: asSession(authenticate(f, other)) }), 'forbidden');
    // 本机可以继续收窄。
    assert.deepEqual(f.service.narrowSession({ sessionId, scopes: ['env:read'], by: LOCAL }).scopes, ['env:read']);
  });

  it('设备的作用域不能超过配对时授予的范围', () => {
    const f = setup();
    const paired = pair(f, LAN, { scopes: ['env:read', 'thread:read'] });
    const device = deviceInState(f, 'active');
    f.service.setDeviceScopes({ deviceId: device.id, scopes: ['thread:read'], by: LOCAL });
    // 调回配对时授予的范围可以，超出不行：要放大只能重新配对。
    f.service.setDeviceScopes({ deviceId: device.id, scopes: ['env:read', 'thread:read'], by: LOCAL });
    failsWith(
      () => f.service.setDeviceScopes({ deviceId: device.id, scopes: ['thread:read', 'thread:write'], by: LOCAL }),
      'scope_escalation',
    );
    // 没有管理权的会话不能调整别人的设备。
    failsWith(
      () => f.service.setDeviceScopes({ deviceId: device.id, scopes: ['thread:read'], by: asSession(authenticate(f, paired)) }),
      'forbidden',
    );
  });

  it('设备调整后它的会话立刻跟随，并通知服务端断开重连', () => {
    const f = setup();
    const paired = pair(f);
    const sessionId = authenticate(f, paired);
    assert.equal(f.service.authenticate({ token: paired.token, facts: LAN }).scopes.length, 3);
    const events: RevocationEvent[] = [];
    f.service.onRevocation((event) => events.push(event));
    const device = deviceInState(f, 'active');
    f.service.setDeviceScopes({ deviceId: device.id, scopes: ['thread:read'], by: LOCAL });
    assert.deepEqual(f.service.authenticate({ token: paired.token, facts: LAN }).scopes, ['thread:read']);
    assert.deepEqual(events, [{ type: 'session', sessionId, deviceId: device.id, reason: 'scopes_changed' }]);
  });

  it('访客会话只能读被分享的那一个线程，不能写（FR-RMT-10）', () => {
    const f = setup();
    const guest = f.service.createGuestLink({ threadId: 'thread-1', by: LOCAL });
    const session = f.service.authenticate({ token: guest.token, facts: LAN });
    assert.deepEqual(session.scopes, ['thread:read']);
    assert.equal(session.guestThreadId, 'thread-1');
    // 没有创建访客链接权限的会话不能创建。
    const plain = pair(f);
    failsWith(() => f.service.createGuestLink({ threadId: 'thread-1', by: asSession(authenticate(f, plain)) }), 'forbidden');
    // 访客不能管理配对。
    failsWith(() => f.service.createPairingCode({ issuer: asSession(session.id) }), 'forbidden');
    // 访客没有设备密钥，不需要设备证明也能换票据。
    const another = f.service.createGuestLink({ threadId: 'thread-2', by: LOCAL });
    const grant = f.service.issueTicket({ token: another.token, facts: LAN });
    assert.equal(f.service.redeemTicket({ ticket: grant.ticket, facts: LAN }).guestThreadId, 'thread-2');
    // 关闭分享即失效；重复关闭是无害的。
    f.service.closeGuestLink(guest.id);
    f.service.closeGuestLink(guest.id);
    failsWith(() => f.service.authenticate({ token: guest.token, facts: LAN }), 'session_revoked');
    // 这个入口只能关访客链接：普通设备的会话不能从这里关掉。
    const deviceSession = f.service.listSessions().find((candidate) => candidate.kind === 'device');
    if (deviceSession === undefined) throw new Error('应当有一个设备会话');
    failsWith(() => f.service.closeGuestLink(deviceSession.id), 'not_found');
  });

  it('列出设备与会话时返回的是副本，改不动内部状态', () => {
    const f = setup();
    pair(f);
    deviceInState(f, 'active').name = '被改过的名字';
    const session = f.service.listSessions()[0];
    if (session === undefined) throw new Error('应当有一个会话');
    session.revokedAt = 1;
    assert.notEqual(deviceInState(f, 'active').name, '被改过的名字');
    assert.equal(f.service.listSessions()[0]?.revokedAt, null);
  });
});

describe('吊销立即生效（FR-RMT-09）', () => {
  it('吊销设备：令牌与已签发的票据立即失效，监听器被调用', () => {
    const f = setup();
    const paired = pair(f);
    const sessionId = authenticate(f, paired);
    const ticket = ticketFor(f, paired);
    const device = deviceInState(f, 'active');
    const events: RevocationEvent[] = [];
    const stop = f.service.onRevocation((event) => events.push(event));
    f.service.revokeDevice(device.id);
    failsWith(() => f.service.authenticate({ token: paired.token, facts: LAN }), 'session_revoked');
    failsWith(() => f.service.redeemTicket({ ticket, facts: LAN }), 'session_revoked');
    assert.deepEqual(events, [{ type: 'session', sessionId, deviceId: device.id, reason: 'revoked' }]);
    // 取消订阅之后不再收到通知。
    stop();
    f.service.revokeAll();
    assert.equal(events.length, 1);
  });

  it('吊销单个会话不影响其他设备的会话', () => {
    const f = setup();
    const first = pair(f);
    const second = pair(f);
    f.service.revokeSession(authenticate(f, first));
    failsWith(() => f.service.authenticate({ token: first.token, facts: LAN }), 'session_revoked');
    assert.equal(authenticate(f, second).length > 0, true);
  });

  it('吊销全部：设备、会话、访客链接、未使用的配对码全部失效', () => {
    const f = setup();
    const paired = pair(f);
    const ticket = ticketFor(f, paired);
    const guest = f.service.createGuestLink({ threadId: 'thread-1', by: LOCAL });
    const pendingGrant = f.service.createPairingCode({ issuer: LOCAL, requireApproval: true });
    const pending = f.service.redeemPairingCode({ code: pendingGrant.code, device: { name: '新手机', publicKey: 'key-pending' }, facts: LAN });
    if (pending.pendingToken === null) throw new Error('待审批设备应当拿到认领凭据');
    const unused = f.service.createPairingCode({ issuer: LOCAL });
    const events: RevocationEvent[] = [];
    f.service.onRevocation((event) => events.push(event));
    f.service.revokeAll();
    assert.deepEqual(events, [{ type: 'all', reason: 'revoked' }]);
    failsWith(() => f.service.authenticate({ token: paired.token, facts: LAN }), 'session_revoked');
    failsWith(() => f.service.redeemTicket({ ticket, facts: LAN }), 'session_revoked');
    failsWith(() => f.service.authenticate({ token: guest.token, facts: LAN }), 'session_revoked');
    // 未使用的配对码不能再兑换；待审批的设备认领不到令牌。
    failsWith(
      () => f.service.redeemPairingCode({ code: unused.code, device: { name: '另一台', publicKey: 'key-unused' }, facts: LAN }),
      'code_used',
    );
    failsWith(() => f.service.claimApprovedDevice({ pendingToken: pending.pendingToken ?? '', facts: LAN }), 'invalid_token');
  });
});

describe('令牌只存哈希，不进 URL（FR-RMT-04、07；FR-SEC-03）', () => {
  it('长效令牌只在兑换响应里出现一次，存储里只有哈希', () => {
    const f = setup();
    const paired = pair(f);
    const stored = f.store.listSessions()[0];
    if (stored === undefined) throw new Error('应当有一个会话');
    assert.equal(stored.tokenHash, secrets.hashSecret(paired.token));
    assert.notEqual(stored.tokenHash, paired.token);
    assert.equal(JSON.stringify(f.store.listSessions()).includes(paired.token), false);
    assert.equal(JSON.stringify(f.store.listDevices()).includes(paired.token), false);
    // 认错令牌时的错误信息不含令牌。
    failsWith(() => f.service.authenticate({ token: `${paired.token}x`, facts: LAN }), 'invalid_token', [paired.token]);
    // 票据里也不带长效令牌。
    assert.equal(ticketFor(f, paired).includes(paired.token), false);
  });

  it('配对码只以哈希存储，错误信息不含明文', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    assert.equal(JSON.stringify(f.store.listPairingCodes()).includes(grant.code), false);
    assert.equal(f.store.listPairingCodes()[0]?.codeHash, secrets.hashSecret(grant.code));
    failsWith(
      () => f.service.redeemPairingCode({ code: `${grant.code}x`, device: { name: 'x', publicKey: 'key-x' }, facts: LAN }),
      'invalid_code',
      [grant.code],
    );
  });

  it('会话与配对码不绑定任何网络地址（FR-RMT-18）', () => {
    const f = setup();
    const paired = pair(f, LOOPBACK);
    const records: object[] = [...f.store.listSessions(), ...f.store.listPairingCodes(), ...f.store.listDevices()];
    for (const record of records) {
      for (const key of Object.keys(record)) {
        assert.equal(/host|address|route|url/i.test(key), false, `${key} 不该出现在记录里`);
      }
    }
    // 同一个令牌从回环、局域网、TLS 通道都能认出来：换一条路由不需要重新配对。
    for (const facts of [LOOPBACK, LAN, TLS]) {
      assert.equal(authenticate(f, paired, facts).length > 0, true);
    }
  });
});

describe('配对码（FR-RMT-04）', () => {
  it('10 分钟后失效', () => {
    const f = setup();
    assert.equal(f.service.createPairingCode({ issuer: LOCAL }).expiresAt - f.now(), 10 * MINUTE);
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    f.advance(10 * MINUTE - 1);
    f.service.redeemPairingCode({ code: grant.code, device: { name: '手机', publicKey: 'key-1' }, facts: LAN });
    const late = f.service.createPairingCode({ issuer: LOCAL });
    f.advance(10 * MINUTE);
    failsWith(
      () => f.service.redeemPairingCode({ code: late.code, device: { name: '手机', publicKey: 'key-2' }, facts: LAN }),
      'code_expired',
    );
  });

  it('只能使用一次，同一时刻多次兑换只成功一次', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    let succeeded = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        f.service.redeemPairingCode({ code: grant.code, device: { name: `手机${attempt}`, publicKey: `key-${attempt}` }, facts: LAN });
        succeeded += 1;
      } catch (error) {
        assert.ok(error instanceof AuthError && error.code === 'code_used');
      }
    }
    assert.equal(succeeded, 1);
    assert.equal(f.service.listDevices().length, 1);
  });

  it('手输容错：大小写、连字符、O 与 0、I 与 1', () => {
    assert.equal(normalizePairingCode(' abcde-oO1Il '), 'ABCDE00111');
    assert.equal(formatPairingCode('ABCDE00111'), 'ABCDE-00111');
    const f = setup(0);
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    assert.equal(grant.code, '0000000000');
    f.service.redeemPairingCode({ code: 'oOooo-OOOoO', device: { name: '手机', publicKey: 'key-1' }, facts: LAN });
    assert.equal(f.service.listDevices().length, 1);
  });

  it('闲置 30 天后要求重新配对，有活动则顺延', () => {
    const f = setup();
    const paired = pair(f);
    f.advance(30 * DAY - 1);
    authenticate(f, paired);
    // 上一行记了一次活动，期限顺延了 30 天。
    f.advance(30 * DAY - 2);
    authenticate(f, paired);
    // 从上一行算起再过整整 30 天，期限就到了。
    f.advance(30 * DAY);
    failsWith(() => authenticate(f, paired), 'session_expired');
    failsWith(
      () =>
        f.service.issueTicket({
          token: paired.token,
          facts: LAN,
          proof: { nonce: 'n'.repeat(16), issuedAt: f.now(), signature: 'x' },
        }),
      'session_expired',
    );
  });
});

describe('短时票据与设备证明（FR-RMT-07）', () => {
  it('换取票据必须附带设备证明', () => {
    const f = setup();
    const paired = pair(f);
    failsWith(() => f.service.issueTicket({ token: paired.token, facts: LAN }), 'invalid_proof');
  });

  it('用错私钥、过期、重放随机数都被拒', () => {
    const f = setup();
    const paired = pair(f);
    failsWith(() => ticketFor(f, paired, { key: '别人的私钥' }), 'invalid_proof');
    failsWith(() => ticketFor(f, paired, { issuedAt: f.now() - PROOF_TTL_MS - 1 }), 'proof_expired');
    const nonce = randomBytes(16).toString('base64url');
    ticketFor(f, paired, { nonce });
    failsWith(() => ticketFor(f, paired, { nonce }), 'proof_replayed');
    // 随机数太短也不行。
    failsWith(() => ticketFor(f, paired, { nonce: 'short' }), 'invalid_proof');
  });

  it('票据有效期默认 60 秒，兑换后得到对应的会话', () => {
    const f = setup();
    const paired = pair(f);
    const issuedAt = f.now();
    const sessionId = authenticate(f, paired);
    const nonce = randomBytes(16).toString('base64url');
    const grant = f.service.issueTicket({
      token: paired.token,
      facts: LAN,
      proof: { nonce, issuedAt, signature: sign(paired.publicKey, sessionId, { nonce, issuedAt }) },
    });
    assert.equal(grant.expiresAt - issuedAt, 60_000);
    assert.equal(f.service.redeemTicket({ ticket: grant.ticket, facts: LAN }).id, sessionId);
  });

  it('票据只能用一次，过期与被篡改都作废', () => {
    const f = setup();
    const paired = pair(f);
    const sessionId = authenticate(f, paired);
    const ticket = ticketFor(f, paired);
    assert.equal(f.service.redeemTicket({ ticket, facts: LAN }).id, sessionId);
    failsWith(() => f.service.redeemTicket({ ticket, facts: LAN }), 'ticket_replayed');
    const later = ticketFor(f, paired);
    f.advance(60_000);
    failsWith(() => f.service.redeemTicket({ ticket: later, facts: LAN }), 'ticket_expired');
    failsWith(() => f.service.redeemTicket({ ticket: `${later}x`, facts: LAN }), 'invalid_ticket');
    failsWith(() => f.service.redeemTicket({ ticket: '不是票据', facts: LAN }), 'invalid_ticket');
    // 编解码能解开、但不是本服务签发的票据：没有签发记录。
    const forged = fakeTickets(f.now).issue({ jti: 'forged', sid: sessionId, exp: f.now() + 1000 }, 1000);
    failsWith(() => f.service.redeemTicket({ ticket: forged, facts: LAN }), 'invalid_ticket');
  });

  it('票据绑定通道：经 TLS 配对的会话，票据不能在明文局域网上兑换', () => {
    const f = setup();
    const paired = pair(f, TLS);
    const ticket = ticketFor(f, paired, { facts: TLS });
    failsWith(() => f.service.redeemTicket({ ticket, facts: LAN }), 'transport_downgrade');
  });
});

describe('通道（FR-SEC-07）', () => {
  it('经 TLS 配对的会话不能走非回环的明文通道', () => {
    const f = setup();
    const paired = pair(f, TLS);
    failsWith(() => authenticate(f, paired, LAN), 'transport_downgrade');
    authenticate(f, paired, LOOPBACK);
    authenticate(f, paired, TLS);
  });

  it('在回环或局域网配对的会话不受限制', () => {
    for (const pairing of [LOOPBACK, LAN]) {
      const f = setup();
      const paired = pair(f, pairing);
      for (const use of [LOOPBACK, LAN, TLS]) authenticate(f, paired, use);
    }
  });
});

describe('新设备需审批（FR-RMT-12）', () => {
  it('待审批设备拿不到会话；批准后用认领凭据换取令牌，凭据只能用一次', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL, requireApproval: true });
    assert.equal(grant.requireApproval, true);
    const result = f.service.redeemPairingCode({ code: grant.code, device: { name: '新手机', publicKey: 'key-new' }, facts: LAN });
    assert.equal(result.session, null);
    assert.equal(result.token, null);
    if (result.pendingToken === null) throw new Error('待审批设备应当拿到认领凭据');
    const pendingToken = result.pendingToken;
    failsWith(() => f.service.claimApprovedDevice({ pendingToken, facts: LAN }), 'device_pending');
    f.service.approveDevice({ deviceId: deviceInState(f, 'pending').id, by: LOCAL });
    const claimed = f.service.claimApprovedDevice({ pendingToken, facts: LAN });
    if (claimed.token === null) throw new Error('认领之后应当拿到令牌');
    authenticate(f, { publicKey: 'key-new', token: claimed.token });
    failsWith(() => f.service.claimApprovedDevice({ pendingToken, facts: LAN }), 'invalid_token');
  });

  it('只有持有管理作用域的会话或本机才能批准；被拒绝的设备认领不到令牌', () => {
    const f = setup();
    const plain = pair(f);
    const grant = f.service.createPairingCode({ issuer: LOCAL, requireApproval: true });
    const pending = f.service.redeemPairingCode({ code: grant.code, device: { name: '新手机', publicKey: 'key-new' }, facts: LAN });
    if (pending.pendingToken === null) throw new Error('待审批设备应当拿到认领凭据');
    const pendingToken = pending.pendingToken;
    const pendingDevice = deviceInState(f, 'pending');
    failsWith(() => f.service.approveDevice({ deviceId: pendingDevice.id, by: asSession(authenticate(f, plain)) }), 'forbidden');
    f.service.rejectDevice({ deviceId: pendingDevice.id, by: LOCAL });
    failsWith(() => f.service.claimApprovedDevice({ pendingToken, facts: LAN }), 'invalid_token');
    // 不在等待批准的设备不能被批准。
    failsWith(() => f.service.approveDevice({ deviceId: deviceInState(f, 'active').id, by: LOCAL }), 'not_pending');
  });
});

describe('逐次核对与防暴力尝试（服务端内核在协同板第 14 节的补充）', () => {
  const phone = { name: '手机', publicKey: 'key-remote' };

  it('isSessionValid 同步回答会话是否仍然有效：吊销、闲置到期之后都是无效', () => {
    const f = setup();
    const paired = pair(f);
    const sessionId = authenticate(f, paired);
    assert.equal(f.service.isSessionValid(sessionId), true);
    assert.equal(f.service.isSessionValid('不存在的会话'), false);
    f.service.revokeSession(sessionId);
    assert.equal(f.service.isSessionValid(sessionId), false);
    // 闲置到期不算有效，但这时候记录还在。
    const second = pair(f);
    const secondId = authenticate(f, second);
    f.advance(30 * DAY);
    assert.equal(f.service.isSessionValid(secondId), false);
    // 吊销设备之后，它名下的会话也都无效。
    f.service.revokeAll();
    assert.equal(f.service.isSessionValid(secondId), false);
  });

  it('同一个远程来源失败次数达到上限后暂时拒绝，连正确的配对码也不比对', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      failsWith(
        () => f.service.redeemPairingCode({ code: `${grant.code}x`, device: phone, facts: LAN, source: 'phone-1' }),
        'invalid_code',
      );
    }
    failsWith(() => f.service.redeemPairingCode({ code: grant.code, device: phone, facts: LAN, source: 'phone-1' }), 'too_many_attempts');
    // 别的来源不受影响：同一个配对码照常能兑换。
    f.service.redeemPairingCode({ code: grant.code, device: phone, facts: LAN, source: 'phone-2' });
    assert.equal(f.service.listDevices().length, 1);
  });

  it('窗口过后恢复；兑换成功会清零', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      failsWith(() => f.service.redeemPairingCode({ code: 'wrong', device: phone, facts: LAN, source: 'phone-1' }), 'invalid_code');
    }
    f.advance(10 * MINUTE);
    const fresh = f.service.createPairingCode({ issuer: LOCAL });
    f.service.redeemPairingCode({ code: fresh.code, device: phone, facts: LAN, source: 'phone-1' });
    assert.equal(f.service.listDevices().length, 1);
  });

  it('时钟读数无效时直接报错，不会把所有过期判断都判成「没过期」', () => {
    const broken = createAuthService({
      store: createMemoryStore(),
      secrets,
      proofs,
      tickets: fakeTickets(() => Number.NaN),
      transport,
      randomBytes: (count) => new Uint8Array(randomBytes(count)),
      now: () => Number.NaN,
    });
    // 任何要先看时间的操作都会直接报错，而不是把过期判断判成「没过期」。
    assert.throws(() => broken.createPairingCode({ issuer: LOCAL }), /时钟/);
    assert.throws(() => broken.redeemPairingCode({ code: 'ABCDE-00111', device: phone, facts: LAN }), /时钟/);
    // 不依赖时间的查询照常：会话不存在就是无效。
    assert.equal(broken.isSessionValid('不存在'), false);
  });

  it('本机连接不传来源，不计失败次数', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    for (let attempt = 0; attempt < 15; attempt += 1) {
      failsWith(() => f.service.redeemPairingCode({ code: 'wrong', device: phone, facts: LOOPBACK }), 'invalid_code');
    }
    f.service.redeemPairingCode({ code: grant.code, device: phone, facts: LOOPBACK });
    assert.equal(f.service.listDevices().length, 1);
  });
});

/** 契约 v1 的线上字段。结果里一个不能多（多了就是泄露），一个不能少（少了界面缺字段）。 */
const DEVICE_KEYS = [
  'id',
  'name',
  'role',
  'grantedScopes',
  'scopes',
  'state',
  'minTransport',
  'createdAt',
  'lastSeenAt',
  'revokedAt',
];
const SESSION_KEYS = [
  'id',
  'kind',
  'deviceId',
  'scopes',
  'guestThreadId',
  'createdAt',
  'lastActiveAt',
  'idleExpiresAt',
  'revokedAt',
];

function expectKeys(value: object, keys: readonly string[]): void {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
}

describe('对外交付的都是契约的线上视图（FR-SEC-03：不含哈希）', () => {
  it('配对结果带角色与配对链接；配对码只在链接的片段里，不进查询串', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL, baseUrl: 'https://marina.example:8443/app?token=不该留下' });
    assert.equal(grant.role, 'responder');
    assert.equal(grant.requireApproval, false);
    expectKeys(grant, ['id', 'code', 'url', 'expiresAt', 'scopes', 'role', 'requireApproval']);
    assert.ok(grant.url !== null);
    const url = new URL(grant.url);
    assert.equal(url.hash, `#pair=${grant.code}`);
    assert.equal(url.search, '', '基地址上的查询串不保留');
    assert.equal(url.origin, 'https://marina.example:8443');
    // 不给基地址就没有链接，配对码照样有。
    assert.equal(f.service.createPairingCode({ issuer: LOCAL }).url, null);
    assert.equal(f.service.createPairingCode({ issuer: LOCAL, role: 'viewer' }).role, 'viewer');
    assert.deepEqual(f.service.createPairingCode({ issuer: LOCAL, role: 'viewer' }).scopes, ['env:read', 'thread:read']);
  });

  it('管理类作用域要显式授予才给；契约里的九个作用域都能授', () => {
    const f = setup();
    assert.deepEqual(
      f.service.createPairingCode({ issuer: LOCAL, scopes: ['settings:write', 'relay:configure'] }).scopes,
      ['settings:write', 'relay:configure'],
    );
    // 默认（按角色预设）不含管理类作用域。
    for (const scope of ['session:manage', 'guest:create', 'settings:write', 'relay:configure']) {
      assert.equal(f.service.createPairingCode({ issuer: LOCAL }).scopes.includes(scope as AuthScope), false);
    }
  });

  it('设备与会话的字段和契约完全一致：没有公钥，没有令牌哈希、认领凭据哈希', () => {
    const f = setup();
    const paired = pair(f, TLS);
    const sessionId = authenticate(f, paired, TLS);
    expectKeys(f.service.listDevices()[0] as object, DEVICE_KEYS);
    expectKeys(f.service.listSessions()[0] as object, SESSION_KEYS);
    expectKeys(f.service.authenticate({ token: paired.token, facts: TLS }), SESSION_KEYS);
    expectKeys(f.service.narrowSession({ sessionId, scopes: ['thread:read'], by: LOCAL }), SESSION_KEYS);
    const device = f.service.setDeviceScopes({ deviceId: f.service.listDevices()[0]?.id ?? '', scopes: ['env:read'], by: LOCAL });
    expectKeys(device, DEVICE_KEYS);
    assert.deepEqual(device.scopes, ['env:read']);
    assert.deepEqual(device.grantedScopes, ['env:read', 'thread:read', 'thread:write']);
  });

  it('存储里有哈希可泄露时，所有对外结果里都找不到它', () => {
    const f = setup();
    const paired = pair(f, TLS);
    const sessionId = authenticate(f, paired, TLS);
    // 让存储里凑齐各类哈希：待审批设备的认领凭据、没用过的配对码、已签发的票据。
    const pendingGrant = f.service.createPairingCode({ issuer: LOCAL, requireApproval: true });
    const pending = f.service.redeemPairingCode({
      code: pendingGrant.code,
      device: { name: '新手机', publicKey: 'key-new' },
      facts: LAN,
    });
    if (pending.pendingToken === null) throw new Error('应当拿到认领凭据');
    f.service.createPairingCode({ issuer: LOCAL });
    const ticket = ticketFor(f, paired, { facts: TLS });

    const stored = [
      ...f.store.listDevices().flatMap((record) => [record.publicKey, record.pendingTokenHash ?? '']),
      ...f.store.listSessions().map((record) => record.tokenHash),
      ...f.store.listPairingCodes().map((record) => record.codeHash),
    ].filter((value) => value !== '');
    assert.ok(stored.length >= 5, '这个用例需要存储里确实有哈希');

    const deviceId = f.service.listDevices()[0]?.id ?? '';
    const pendingDeviceId = pending.device.id;
    const results: unknown[] = [
      pending,
      f.service.listDevices(),
      f.service.listSessions(),
      f.service.authenticate({ token: paired.token, facts: TLS }),
      f.service.redeemTicket({ ticket, facts: TLS }),
      f.service.narrowSession({ sessionId, scopes: ['thread:read'], by: LOCAL }),
      f.service.setDeviceScopes({ deviceId, scopes: ['env:read'], by: LOCAL }),
      f.service.createGuestLink({ threadId: 't1', by: LOCAL }),
      f.service.approveDevice({ deviceId: pendingDeviceId, by: LOCAL }),
      f.service.claimApprovedDevice({ pendingToken: pending.pendingToken, facts: LAN }),
    ];
    const serialized = JSON.stringify(results);
    for (const value of stored) {
      assert.equal(serialized.includes(value), false, '对外结果里出现了存储里的哈希或公钥');
    }
    for (const field of ['tokenHash', 'pendingTokenHash', 'codeHash', 'publicKey']) {
      assert.equal(serialized.includes(`"${field}"`), false, `对外结果里出现了字段 ${field}`);
    }
  });

  it('认领待审批的设备：交出去的设备已是可用状态，会话是设备会话', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL, requireApproval: true });
    const pending = f.service.redeemPairingCode({ code: grant.code, device: { name: '新手机', publicKey: 'key-new' }, facts: LAN });
    expectKeys(pending, ['device', 'session', 'token', 'pendingToken']);
    expectKeys(pending.device, DEVICE_KEYS);
    assert.equal(pending.device.state, 'pending');
    assert.equal(pending.session, null);
    if (pending.pendingToken === null) throw new Error('应当拿到认领凭据');
    f.service.approveDevice({ deviceId: pending.device.id, by: LOCAL });
    const claimed = f.service.claimApprovedDevice({ pendingToken: pending.pendingToken, facts: LAN });
    assert.equal(claimed.device.id, pending.device.id);
    assert.equal(claimed.device.state, 'active');
    assert.equal(claimed.device.lastSeenAt, f.now());
    expectKeys(claimed.device, DEVICE_KEYS);
    expectKeys(claimed.session as object, SESSION_KEYS);
    assert.equal(claimed.session?.kind, 'device');
    assert.equal(claimed.pendingToken, null);
    assert.ok(claimed.token !== null);
  });

  it('requireScopes 直接接受 redeemTicket 返回的会话视图', () => {
    const f = setup();
    const paired = pair(f, TLS);
    const ticket = ticketFor(f, paired, { facts: TLS });
    const session = f.service.redeemTicket({ ticket, facts: TLS });
    assert.equal('tokenHash' in session, false);
    requireScopes(session, ['thread:read']);
    requireScopes(session, ['thread:read', 'thread:write'], '某个线程');
    assert.throws(
      () => requireScopes(session, ['terminal:operate']),
      (error: unknown) => error instanceof AuthError && error.code === 'forbidden',
    );
  });
});
