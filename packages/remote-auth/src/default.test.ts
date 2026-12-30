import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { createNodeAuthService, generateTicketKey } from './default.ts';
import { createProof, generateDeviceKeyPair } from './proof.ts';
import { requireScopes } from './scopes.ts';
import { createMemoryStore } from './store.ts';
import { buildPairingLink, pairingCodeFromLink, transportFactsFor } from './transport.ts';
import { AuthError, type Issuer } from './types.ts';

const LOCAL: Issuer = { kind: 'local' };

function setup() {
  let at = 1_760_000_000_000;
  const store = createMemoryStore();
  const service = createNodeAuthService({ store, ticketKey: generateTicketKey(), now: () => at });
  return { service, now: () => at };
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof AuthError && error.code === code;
}

describe('用真实的密码学实现走通一遍（FR-RMT-04、07；FR-RMT-09）', () => {
  it('配对 → 换票据 → 建立长连接 → 逐方法校验作用域', () => {
    const f = setup();
    // 服务端：签发配对码，生成配对链接。
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    // security-allow(plain-http): 样例：手机经局域网直连（FR-RMT-03）拿到了配对链接的基地址；只是拼链接与推断通道事实，不发请求
    const link = buildPairingLink('http://192.168.1.8:4173/', grant.code);
    const facts = transportFactsFor(link);

    // 手机：扫描链接，生成设备证明密钥，兑换配对码。
    const phone = generateDeviceKeyPair();
    const result = f.service.redeemPairingCode({
      code: pairingCodeFromLink(link) ?? '',
      device: { name: '我的手机', publicKey: phone.publicKey },
      facts,
    });
    if (result.token === null) throw new Error('配对之后应当拿到令牌');
    const token = result.token;

    // 手机：用设备私钥签一次挑战，换短时票据。
    const session = f.service.authenticate({ token, facts });
    const proof = () => {
      const nonce = randomBytes(16).toString('base64url');
      return { nonce, issuedAt: f.now(), signature: createProof(phone.privateKey, { sessionId: session.id, nonce, issuedAt: f.now() }) };
    };
    const issued = f.service.issueTicket({ token, facts, proof: proof() });

    // 服务端：长连接的第一帧带来票据，兑换出会话；之后逐方法校验作用域。
    const connection = f.service.redeemTicket({ ticket: issued.ticket, facts });
    assert.equal(connection.id, session.id);
    requireScopes(connection, ['thread:read'], 'thread-1');
    assert.throws(() => requireScopes(connection, ['terminal:operate']), isCode('forbidden'));

    // 拿到令牌但没有设备私钥的人，换不到票据。
    const thief = generateDeviceKeyPair();
    const nonce = randomBytes(16).toString('base64url');
    assert.throws(
      () =>
        f.service.issueTicket({
          token,
          facts,
          proof: { nonce, issuedAt: f.now(), signature: createProof(thief.privateKey, { sessionId: session.id, nonce, issuedAt: f.now() }) },
        }),
      isCode('invalid_proof'),
    );
  });

  it('吊销设备之后，先前签发的票据也立刻作废', () => {
    const f = setup();
    const grant = f.service.createPairingCode({ issuer: LOCAL });
    const phone = generateDeviceKeyPair();
    const facts = { loopback: false, tls: false };
    const result = f.service.redeemPairingCode({ code: grant.code, device: { name: '我的手机', publicKey: phone.publicKey }, facts });
    if (result.token === null || result.session === null) throw new Error('配对之后应当建立会话');
    const nonce = randomBytes(16).toString('base64url');
    const issued = f.service.issueTicket({
      token: result.token,
      facts,
      proof: { nonce, issuedAt: f.now(), signature: createProof(phone.privateKey, { sessionId: result.session.id, nonce, issuedAt: f.now() }) },
    });
    const device = f.service.listDevices()[0];
    if (device === undefined) throw new Error('应当有一台设备');
    f.service.revokeDevice(device.id);
    assert.throws(() => f.service.redeemTicket({ ticket: issued.ticket, facts }), isCode('session_revoked'));
  });
});
