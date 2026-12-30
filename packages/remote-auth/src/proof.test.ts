import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes, sign as signBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { fromBase64url } from './secrets.ts';
import { createProof, DEFAULT_PROOF_TTL_MS, generateDeviceKeyPair, proofVerifier } from './proof.ts';

const claims = { sessionId: 'session-1', nonce: randomBytes(16).toString('base64url'), issuedAt: 1_760_000_000_000 };

describe('设备证明密钥与证明（FR-RMT-07）', () => {
  it('密钥对是 32 字节原始 Ed25519 密钥的 base64url，与 JWK 表示互通', () => {
    const pair = generateDeviceKeyPair();
    assert.equal(fromBase64url(pair.publicKey)?.length, 32);
    assert.equal(fromBase64url(pair.privateKey)?.length, 32);
    // 用 JWK 形式重建同一把私钥来签名，结果应当和 createProof 一致，说明 d 与 x 对上了。
    const jwkKey = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: pair.privateKey, x: pair.publicKey }, format: 'jwk' });
    const expected = signBytes(null, Buffer.from(`marina-proof-v1\n${claims.sessionId}\n${claims.nonce}\n${claims.issuedAt}`), jwkKey).toString(
      'base64url',
    );
    assert.equal(createProof(pair.privateKey, claims), expected);
    // 两次生成的密钥对不同。
    assert.notEqual(generateDeviceKeyPair().privateKey, pair.privateKey);
  });

  it('正确私钥签的证明通过校验', () => {
    const pair = generateDeviceKeyPair();
    const signature = createProof(pair.privateKey, claims);
    assert.equal(
      proofVerifier.verifyProof({ publicKey: pair.publicKey, signature, now: claims.issuedAt + 1_000, ...claims }),
      null,
    );
  });

  it('换一把私钥、改动会话标识、改动随机数都被拒', () => {
    const pair = generateDeviceKeyPair();
    const other = generateDeviceKeyPair();
    const signature = createProof(pair.privateKey, claims);
    const base = { signature, now: claims.issuedAt, ...claims };
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: other.publicKey }), 'invalid_signature');
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: pair.publicKey, sessionId: 'session-2' }), 'invalid_signature');
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: pair.publicKey, nonce: `${claims.nonce}x` }), 'invalid_signature');
  });

  it('签发时间与当前时间相差超过有效期就被拒，无论早还是晚', () => {
    const pair = generateDeviceKeyPair();
    const signature = createProof(pair.privateKey, claims);
    const verify = (now: number): string | null =>
      proofVerifier.verifyProof({ publicKey: pair.publicKey, signature, now, ...claims });
    assert.equal(verify(claims.issuedAt + DEFAULT_PROOF_TTL_MS), null);
    assert.equal(verify(claims.issuedAt - DEFAULT_PROOF_TTL_MS), null);
    assert.equal(verify(claims.issuedAt + DEFAULT_PROOF_TTL_MS + 1), 'proof_expired');
    assert.equal(verify(claims.issuedAt - DEFAULT_PROOF_TTL_MS - 1), 'proof_expired');
    assert.equal(verify(Number.NaN), 'proof_expired');
  });

  it('私钥不合法时报错；公钥不合法、签名长度不对时校验不通过', () => {
    assert.throws(() => createProof('not-a-key', claims));
    assert.throws(() => createProof('', claims));
    const pair = generateDeviceKeyPair();
    const signature = createProof(pair.privateKey, claims);
    const base = { signature, now: claims.issuedAt, ...claims };
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: 'bad' }), 'invalid_key');
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: '' }), 'invalid_key');
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: pair.publicKey, signature: 'AAAA' }), 'invalid_signature');
    assert.equal(proofVerifier.verifyProof({ ...base, publicKey: pair.publicKey, signature: 'not+base64url' }), 'invalid_signature');
  });

  it('证明与公钥里都不含私钥', () => {
    const pair = generateDeviceKeyPair();
    const signature = createProof(pair.privateKey, claims);
    assert.equal(signature.includes(pair.privateKey), false);
    assert.equal(pair.publicKey.includes(pair.privateKey), false);
    assert.equal(fromBase64url(signature)?.length, 64);
  });
});
