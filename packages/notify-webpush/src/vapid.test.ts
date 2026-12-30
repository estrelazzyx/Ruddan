import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { fromBase64url } from './bytes.ts';
import { generateKeyPair, isMatchingKeyPair, keyPairFromPrivateKey } from './p256.ts';
import type { VapidKeyPair } from './types.ts';
import { WebPushError } from './types.ts';
import { MAILTO, claimsOf, createFakePushService } from './testing.ts';
import {
  VAPID_DEFAULT_TTL_SECONDS,
  VAPID_MAX_TTL_SECONDS,
  createVapidAuthorization,
  generateVapidKeyPair,
  originOf,
  validateVapidKeyPair,
  verifyVapidToken,
} from './vapid.ts';

const NOW = Date.UTC(2026, 11, 12, 4, 0, 0);
const ENDPOINT = 'https://push.example.com/subscribe/abc';
const HOUR = 3600;

async function codeOf(run: () => unknown): Promise<string> {
  try {
    run();
    return '（没有报错）';
  } catch (error) {
    return error instanceof WebPushError ? error.code : String(error);
  }
}

/** 用 WebCrypto 验签：与被测代码里的 node:crypto.verify 不是同一条调用路径。 */
async function signatureIsValid(token: string, publicKey: string): Promise<boolean> {
  const subtle = globalThis.crypto.subtle;
  const point = fromBase64url(publicKey);
  if (point === null) return false;
  const key = await subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(point.subarray(1, 33)).toString('base64url'),
      y: Buffer.from(point.subarray(33, 65)).toString('base64url'),
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const signature = Buffer.from(parts[2] ?? '', 'base64url');
  return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'));
}

function partJson(token: string, index: 0 | 1): Record<string, unknown> {
  const part = token.split('.')[index];
  return JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('VAPID 密钥（RFC 8292）', () => {
  it('生成的密钥是配套的：公钥 65 字节（0x04 开头），私钥 32 字节', () => {
    const vapid = generateVapidKeyPair();
    validateVapidKeyPair(vapid);
    const publicKey = fromBase64url(vapid.publicKey);
    const privateKey = fromBase64url(vapid.privateKey);
    assert.equal(publicKey?.byteLength, 65);
    assert.equal(publicKey?.[0], 4);
    assert.equal(privateKey?.byteLength, 32);
    // 公钥就是登记订阅时交给浏览器的 applicationServerKey。
    assert.equal(vapid.publicKey.includes('='), false);
  });

  it('生成的私钥固定 32 字节：开头是 0 的那一种也算配套（大约每 256 个里有一个）', () => {
    // 确定性的回归：直接用一个首字节为 0 的私钥。
    const leading = Uint8Array.from(Array.from({ length: 32 }, (_value, index) => index));
    const encoded = Buffer.from(leading).toString('base64url');
    const pair = keyPairFromPrivateKey(encoded);
    assert.ok(pair !== null);
    assert.equal(pair.privateKey, encoded, '私钥原样保留，不丢开头的 0');
    assert.equal(fromBase64url(pair.privateKey)?.byteLength, 32);
    validateVapidKeyPair(pair);

    // 再生成一批：每一对的私钥都该是 32 字节，并且配套。
    let withLeadingZero = 0;
    for (let index = 0; index < 1200; index += 1) {
      const generated = generateKeyPair();
      const privateKey = fromBase64url(generated.privateKey);
      if (privateKey?.[0] === 0) withLeadingZero += 1;
      assert.equal(privateKey?.byteLength, 32);
      assert.equal(isMatchingKeyPair(generated), true);
    }
    // 1200 个里出现至少一个首字节为 0 的概率超过 99%。这条断言只是为了确认上面确实覆盖到了那种情况。
    assert.ok(withLeadingZero >= 1, `这一批里没有出现首字节为 0 的私钥（${withLeadingZero}）`);
  });

  it('不配套、长度不对、不是曲线上的私钥，都通不过检查', async () => {
    const a = generateKeyPair();
    const b = generateKeyPair();
    validateVapidKeyPair(a);
    assert.equal(await codeOf(() => validateVapidKeyPair({ publicKey: a.publicKey, privateKey: b.privateKey })), 'invalid_vapid');
    assert.equal(await codeOf(() => validateVapidKeyPair({ publicKey: a.publicKey.slice(0, 20), privateKey: a.privateKey })), 'invalid_vapid');
    assert.equal(
      await codeOf(() => validateVapidKeyPair({ publicKey: Buffer.from(randomBytes(65)).toString('base64url'), privateKey: a.privateKey })),
      'invalid_vapid',
    );
    assert.equal(await codeOf(() => validateVapidKeyPair({ publicKey: a.publicKey, privateKey: 'AAAA' })), 'invalid_vapid');
    assert.equal(
      await codeOf(() => validateVapidKeyPair({ publicKey: a.publicKey, privateKey: Buffer.from(new Uint8Array(32)).toString('base64url') })),
      'invalid_vapid',
    );
    assert.equal(await codeOf(() => validateVapidKeyPair({ publicKey: '不是密钥', privateKey: a.privateKey })), 'invalid_vapid');
  });
});

describe('Authorization 头', () => {
  const vapid: VapidKeyPair = generateKeyPair();

  it('格式是 vapid t=<JWT>, k=<公钥>；JWT 的头部是 ES256，声明是 aud、exp、sub', async () => {
    const { authorization, token } = createVapidAuthorization({
      endpoint: ENDPOINT,
      vapid,
      subject: MAILTO,
      expiresInSeconds: 600,
      now: NOW,
    });
    assert.equal(authorization, `vapid t=${token}, k=${vapid.publicKey}`);
    assert.deepEqual(partJson(token, 0), { alg: 'ES256', typ: 'JWT' });
    assert.deepEqual(partJson(token, 1), { aud: 'https://push.example.com', exp: NOW / 1000 + 600, sub: MAILTO });
    // 声明里只有这三项：不带 endpoint 的路径，也不带任何标识用户的信息。
    assert.deepEqual(Object.keys(partJson(token, 1)).sort(), ['aud', 'exp', 'sub']);
    assert.equal(await signatureIsValid(token, vapid.publicKey), true);
    assert.equal(await signatureIsValid(token, generateKeyPair().publicKey), false);
  });

  it('有效期最多 12 小时；不是有限数的用默认值；最少 1 秒', () => {
    const expOf = (expiresInSeconds: number): number => {
      const { token } = createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: MAILTO, expiresInSeconds, now: NOW });
      return Number(partJson(token, 1)['exp']);
    };
    assert.equal(expOf(999 * HOUR) - NOW / 1000, VAPID_MAX_TTL_SECONDS);
    assert.equal(expOf(3600) - NOW / 1000, 3600);
    assert.equal(expOf(Number.NaN) - NOW / 1000, VAPID_DEFAULT_TTL_SECONDS);
    assert.equal(expOf(0) - NOW / 1000, 1);
    assert.equal(expOf(-5) - NOW / 1000, 1);
  });

  it('aud 是 endpoint 的来源：带非默认端口，不带路径；只用 https 或 http 的地址', () => {
    assert.equal(originOf('https://fcm.googleapis.com/wpush/v1/abc?x=1'), 'https://fcm.googleapis.com');
    assert.equal(originOf('https://push.example.com:8443/subscribe/abc'), 'https://push.example.com:8443');
    assert.equal(originOf('http://127.0.0.1:8080/subscribe/abc'), 'http://127.0.0.1:8080');
    // JWT 里的 aud 就是这个来源。
    const { token } = createVapidAuthorization({ endpoint: 'https://push.example.com:8443/x', vapid, subject: MAILTO, now: NOW });
    assert.equal(partJson(token, 1)['aud'], 'https://push.example.com:8443');
  });

  it('subject 必须是 mailto 或 https 地址；endpoint 必须是合法的 http(s) 地址', async () => {
    assert.equal(await codeOf(() => createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: '我' })), 'invalid_vapid');
    // security-allow(plain-http): 反例：断言明文的主题地址会被拒（VAPID 的 subject 只能是 mailto 或 https）
    assert.equal(await codeOf(() => createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: 'http://example.com' })), 'invalid_vapid');
    assert.equal(await codeOf(() => createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: 'mailto:not-an-address' })), 'invalid_vapid');
    assert.equal(await codeOf(() => createVapidAuthorization({ endpoint: 'ftp://push.example.com/x', vapid, subject: MAILTO })), 'invalid_endpoint');
    assert.equal(await codeOf(() => createVapidAuthorization({ endpoint: '不是一个地址', vapid, subject: MAILTO })), 'invalid_endpoint');
  });
});

describe('验证 JWT（诊断用）', () => {
  it('签名、有效期、来源都要对', () => {
    const vapid = generateKeyPair();
    const { token } = createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: MAILTO, expiresInSeconds: 60, now: NOW });
    assert.deepEqual(verifyVapidToken(token, vapid.publicKey, { now: NOW }), { aud: 'https://push.example.com', exp: NOW / 1000 + 60, sub: MAILTO });
    // 过期了。
    assert.equal(verifyVapidToken(token, vapid.publicKey, { now: NOW + 61_000 }), null);
    // 来源不对。
    assert.equal(verifyVapidToken(token, vapid.publicKey, { now: NOW, origin: 'https://other.example.com' }), null);
    // 签名被改过。
    const tampered = token.slice(0, -3) + (token.endsWith('AAA') ? 'BBB' : 'AAA');
    assert.equal(verifyVapidToken(tampered, vapid.publicKey, { now: NOW }), null);
    // 公钥不对、格式不对。
    assert.equal(verifyVapidToken(token, generateKeyPair().publicKey, { now: NOW }), null);
    assert.equal(verifyVapidToken('不是JWT', vapid.publicKey), null);
    assert.equal(verifyVapidToken(token, '不是公钥'), null);
  });
});

describe('假推送服务', () => {
  it('按设定回答，并记下请求', async () => {
    const vapid = generateKeyPair();
    const service = createFakePushService();
    service.respond((_request, index) => ({ status: index === 0 ? 201 : 429, retryAfter: index === 1 ? '30' : undefined }));
    const first = await service.fetch('https://push.example.com/a', { method: 'POST', headers: { Authorization: 'x' }, body: new Uint8Array([1]) });
    const second = await service.fetch('https://push.example.com/b', { method: 'POST', headers: {}, body: new Uint8Array() });
    assert.equal(first.status, 201);
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('Retry-After'), '30');
    assert.equal(first.headers.get('Retry-After'), null);
    assert.equal(service.requests.length, 2);
    assert.equal(service.request(0).url, 'https://push.example.com/a');
  });

  it('claimsOf 核对 JWT 的签名与公钥', () => {
    const vapid = generateKeyPair();
    const { authorization } = createVapidAuthorization({ endpoint: ENDPOINT, vapid, subject: MAILTO, now: 0 });
    const request = { url: ENDPOINT, headers: { Authorization: authorization }, body: new Uint8Array() };
    assert.equal(claimsOf(request, vapid)['sub'], MAILTO);
    const other = generateKeyPair();
    assert.throws(() => claimsOf(request, other), /k 不是服务端的公钥/);
    assert.throws(() => claimsOf({ ...request, headers: { Authorization: 'Bearer abc' } }, vapid), /格式不对/);
  });
});
