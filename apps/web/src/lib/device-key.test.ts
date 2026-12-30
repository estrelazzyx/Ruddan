/**
 * 浏览器里的设备证明密钥（FR-RMT-07）：公钥与签名的线格式要和服务端认的一致。
 * 除了按格式自己核一遍，还直接拿服务端用的那个校验实现（@marina/remote-auth 的 proofVerifier）来验，
 * 两边对不上的话在这里就会红。
 *
 * 相对路径 import 一律带扩展名。
 */
import assert from 'node:assert/strict';
import { createPublicKey, verify as verifyBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { proofMessage, webCryptoSigner, type DeviceProofKey, type ProofClaims } from './device-key.ts';

const CLAIMS: ProofClaims = { sessionId: 'ses_1', nonce: 'AbCdEfGhIjKlMnOpQrStUv', issuedAt: 1_700_000_000_000 };
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** 服务端那边的算法：原始的 32 字节公钥前面补上 DER 前缀，再用 Ed25519 验签。 */
function serverWouldAccept(publicKey: string, signature: string): boolean {
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' });
  return verifyBytes(null, Buffer.from(proofMessage(CLAIMS)), key, Buffer.from(signature, 'base64url'));
}

async function key(): Promise<DeviceProofKey> {
  const problem = await webCryptoSigner.available();
  assert.equal(problem, null, 'Node 自带的 WebCrypto 应该能用');
  return webCryptoSigner.generate();
}

describe('设备证明密钥', () => {
  it('公钥是 base64url 的 32 字节原始密钥', async () => {
    const { publicKey } = await key();
    assert.match(publicKey, /^[A-Za-z0-9_-]+$/);
    assert.equal(Buffer.from(publicKey, 'base64url').length, 32);
  });

  it('签名是 64 字节，服务端那边的算法验得过', async () => {
    const pair = await key();
    const signature = await pair.sign(CLAIMS);
    assert.equal(Buffer.from(signature, 'base64url').length, 64);
    assert.equal(serverWouldAccept(pair.publicKey, signature), true);
    // 换一个随机数签名就不同，并且不同的一笔验不过。
    const other = await pair.sign({ ...CLAIMS, nonce: 'ZyXwVuTsRqPoNmLkJiHgFe' });
    assert.notEqual(other, signature);
    assert.equal(serverWouldAccept(pair.publicKey, other), false);
  });

  it('两把密钥的公钥不同，各自只认自己的签名', async () => {
    const [a, b] = await Promise.all([key(), key()]);
    assert.notEqual(a.publicKey, b.publicKey);
    assert.equal(serverWouldAccept(b.publicKey, await a.sign(CLAIMS)), false);
  });

  it('服务端真正用的校验实现认这个签名；被改过、已过期的认不出', async () => {
    // 按相对路径直接取服务端那个包的源码：它还没有链接进 node_modules。路径拼出来再导入，
    // 这样本包的类型检查不会把那边的文件也拉进来。
    const source = new URL('../../../../packages/remote-auth/src/index.ts', import.meta.url).href;
    const remoteAuth = (await import(source)) as { proofVerifier: { verifyProof(input: Record<string, unknown>): string | null } };
    const pair = await key();
    const signature = await pair.sign(CLAIMS);
    // 别的密钥对同样内容签的：格式没问题，只是不是这把钥匙签的。
    const forged = await (await key()).sign(CLAIMS);
    const input = { publicKey: pair.publicKey, sessionId: CLAIMS.sessionId, nonce: CLAIMS.nonce, issuedAt: CLAIMS.issuedAt, signature, now: CLAIMS.issuedAt };
    assert.equal(remoteAuth.proofVerifier.verifyProof(input), null);
    assert.equal(remoteAuth.proofVerifier.verifyProof({ ...input, signature: forged }), 'invalid_signature');
    assert.equal(remoteAuth.proofVerifier.verifyProof({ ...input, now: CLAIMS.issuedAt + 120_000 }), 'proof_expired');
    assert.equal(remoteAuth.proofVerifier.verifyProof({ ...input, nonce: `${CLAIMS.nonce}x` }), 'invalid_signature');
  });

  it('存下来的私钥还是不可导出，读回来之后照常签名', async () => {
    const pair = await key();
    const stored = pair.stored as CryptoKey;
    assert.equal(stored.extractable, false);
    // 进出 IndexedDB 走的就是结构化克隆。
    const restored = webCryptoSigner.restore(pair.publicKey, structuredClone(stored));
    assert.notEqual(restored, null);
    assert.equal(serverWouldAccept(pair.publicKey, await restored!.sign(CLAIMS)), true);
  });

  it('存下来的东西认不出来时不硬恢复', () => {
    assert.equal(webCryptoSigner.restore('AAAA', null), null);
    assert.equal(webCryptoSigner.restore('AAAA', 'not-a-key'), null);
    assert.equal(webCryptoSigner.restore('AAAA', {}), null);
  });

  it('没有 WebCrypto 时说清楚是哪一种用不了', async () => {
    const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
    const secureDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
    const hide = (value: unknown): void => { Object.defineProperty(globalThis, 'isSecureContext', { value, configurable: true }); };
    try {
      Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true, writable: true });
      hide(false);
      assert.equal(await webCryptoSigner.available(), 'insecure_context');
      hide(true);
      assert.equal(await webCryptoSigner.available(), 'unsupported');
    } finally {
      Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
      if (secureDescriptor) Object.defineProperty(globalThis, 'isSecureContext', secureDescriptor);
      else delete (globalThis as { isSecureContext?: unknown }).isSecureContext;
    }
    assert.equal(await webCryptoSigner.available(), null);
  });
});
