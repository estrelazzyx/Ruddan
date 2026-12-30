import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from 'node:crypto';
import { fromBase64url, toBase64url } from './secrets.ts';
import type { ProofVerifier } from './types.ts';

/** 设备证明的默认有效期。与服务层自己的核对保持一致。 */
export const DEFAULT_PROOF_TTL_MS = 60_000;

// Ed25519 的 DER 前缀：公钥是 SPKI（12 字节前缀），私钥是 PKCS#8（16 字节前缀），后面都紧跟 32 字节的原始密钥。
// 对外只交换原始的 32 字节（base64url），DER 只在进出 node:crypto 时临时拼出来。
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const KEY_LENGTH = 32;
/** Ed25519 的签名固定是 64 字节。 */
const SIGNATURE_LENGTH = 64;
const CONTEXT = 'marina-proof-v1';

export interface DeviceKeyPair {
  /** 设备证明公钥，base64url 的 32 字节原始密钥。配对时交给服务端。 */
  publicKey: string;
  /** 设备私钥，base64url 的 32 字节原始密钥。只留在设备上，不进日志、不进对话。 */
  privateKey: string;
}

export interface ProofClaims {
  sessionId: string;
  nonce: string;
  issuedAt: number;
}

function rawToPublic(raw: Uint8Array): KeyObject | null {
  if (raw.length !== KEY_LENGTH) return null;
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

function rawToPrivate(raw: Uint8Array | null): KeyObject | null {
  if (raw === null || raw.length !== KEY_LENGTH) return null;
  try {
    return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(raw)]), format: 'der', type: 'pkcs8' });
  } catch {
    return null;
  }
}

/** 生成一对设备证明密钥（Ed25519）。 */
export function generateDeviceKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    publicKey: toBase64url(new Uint8Array(spki.buffer, spki.byteOffset + spki.length - KEY_LENGTH, KEY_LENGTH)),
    privateKey: toBase64url(new Uint8Array(pkcs8.buffer, pkcs8.byteOffset + pkcs8.length - KEY_LENGTH, KEY_LENGTH)),
  };
}

/** 被签名的内容。三段都不含换行（会话标识与随机数是 base64url，签发时间是十进制数字），所以用换行分隔没有歧义。 */
function canonicalBytes(claims: ProofClaims): Buffer {
  return Buffer.from(`${CONTEXT}\n${claims.sessionId}\n${claims.nonce}\n${claims.issuedAt}`, 'utf8');
}

/** 用设备私钥对一次挑战签名。 */
export function createProof(privateKey: string, claims: ProofClaims): string {
  const key = rawToPrivate(fromBase64url(privateKey));
  if (key === null) throw new Error('设备私钥不合法');
  return toBase64url(signBytes(null, canonicalBytes(claims), key));
}

/** 生产用的证明校验。 */
export const proofVerifier: ProofVerifier = {
  verifyProof: ({ publicKey, sessionId, nonce, issuedAt, signature, now }) => {
    // 时钟读数不是有限数时，「是否过期」的比较会悄悄判成没过期，所以一并当成过期处理。
    if (!Number.isFinite(issuedAt) || !Number.isFinite(now) || Math.abs(now - issuedAt) > DEFAULT_PROOF_TTL_MS) {
      return 'proof_expired';
    }
    const key = rawToPublic(fromBase64url(publicKey) ?? new Uint8Array(0));
    if (key === null) return 'invalid_key';
    const rawSignature = fromBase64url(signature);
    if (rawSignature === null || rawSignature.length !== SIGNATURE_LENGTH) return 'invalid_signature';
    let valid = false;
    try {
      valid = verifyBytes(null, canonicalBytes({ sessionId, nonce, issuedAt }), key, rawSignature);
    } catch {
      valid = false;
    }
    return valid ? null : 'invalid_signature';
  },
};
