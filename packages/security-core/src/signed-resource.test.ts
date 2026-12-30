import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { MIN_KEY_BYTES, createResourceKey, signResource, verifyResource } from './signed-resource.ts';

const key = new Uint8Array(randomBytes(32));
const now = 1_700_000_000_000;

test('FR-SEC-05 有效令牌通过，并带回文件标识与过期时间', () => {
  const token = signResource(key, { fileId: 'att/abc', expiresAt: now + 60_000 });
  assert.deepEqual(verifyResource(key, token, { fileId: 'att/abc', now }), {
    ok: true,
    fileId: 'att/abc',
    expiresAt: now + 60_000,
  });
  // 恰好在过期时刻失效。
  assert.deepEqual(verifyResource(key, token, { fileId: 'att/abc', now: now + 59_999 }), {
    ok: true,
    fileId: 'att/abc',
    expiresAt: now + 60_000,
  });
});

test('FR-SEC-05 换一个文件、过期、篡改、换密钥、改载荷都拒绝', () => {
  const token = signResource(key, { fileId: 'att/abc', expiresAt: now + 60_000 });
  const flip = (text: string) => text.slice(0, -1) + (text.endsWith('A') ? 'B' : 'A');
  const [payload, signature] = token.split('.') as [string, string];
  const forge = (body: unknown) =>
    `${Buffer.from(JSON.stringify(body)).toString('base64url')}.${signature}`;

  assert.deepEqual(verifyResource(key, token, { fileId: 'att/abd', now }), { ok: false, reason: 'file-mismatch' });
  assert.deepEqual(verifyResource(key, token, { fileId: 'att/abc', now: now + 60_000 }), {
    ok: false,
    reason: 'expired',
  });
  assert.deepEqual(verifyResource(key, flip(token), { fileId: 'att/abc', now }), { ok: false, reason: 'bad-signature' });
  assert.deepEqual(
    verifyResource(new Uint8Array(randomBytes(32)), token, { fileId: 'att/abc', now }),
    { ok: false, reason: 'bad-signature' },
  );
  // 拿旧签名配新载荷：延长有效期、换成别的文件，都过不了。
  assert.deepEqual(verifyResource(key, forge({ f: 'att/abc', e: now + 3_600_000 }), { fileId: 'att/abc', now }), {
    ok: false,
    reason: 'bad-signature',
  });
  assert.deepEqual(verifyResource(key, forge({ f: 'att/other', e: now + 60_000 }), { fileId: 'att/other', now }), {
    ok: false,
    reason: 'bad-signature',
  });
  assert.equal(payload.length > 0, true);
});

test('FR-SEC-05 形状不对的令牌一律拒绝', () => {
  for (const token of ['', 'abc', '.sig', 'payload.', 'a.b.c', '   ', `${'A'.repeat(40)}.${'B'.repeat(43)}`]) {
    const result = verifyResource(key, token, { fileId: 'att/abc', now });
    assert.equal(result.ok, false, token);
  }
});

test('FR-SEC-05 令牌里只有文件标识与过期时间，不认绝对路径', () => {
  const token = signResource(key, { fileId: 'att/abc', expiresAt: now });
  const payload = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'));
  assert.deepEqual(payload, { f: 'att/abc', e: now });
  assert.equal(token.includes('/Users'), false);
  for (const fileId of ['/Users/me/secret.txt', 'C:\\Users\\me.txt', '', 'x'.repeat(513)]) {
    assert.throws(() => signResource(key, { fileId, expiresAt: now }), TypeError);
  }
  // 文件标识里带点号、斜杠这类分隔符也不会把载荷和签名拆错。
  const tricky = signResource(key, { fileId: 'a.b/c.d', expiresAt: now + 1 });
  assert.equal(verifyResource(key, tricky, { fileId: 'a.b/c.d', now }).ok, true);
});

test('FR-SEC-05 密钥太短时拒绝签发', () => {
  assert.throws(() => signResource(new Uint8Array(MIN_KEY_BYTES - 1), { fileId: 'a', expiresAt: now }), TypeError);
  assert.throws(() => signResource(new Uint8Array(0), { fileId: 'a', expiresAt: now }), TypeError);
  assert.equal(signResource(new Uint8Array(MIN_KEY_BYTES), { fileId: 'a', expiresAt: now }).includes('.'), true);
  const fresh = createResourceKey();
  assert.equal(fresh.byteLength, 32);
  assert.notDeepEqual(fresh, createResourceKey());
});
