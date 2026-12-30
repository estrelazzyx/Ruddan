/**
 * P-256 密钥的生成、编码与校验。
 * 约定：公钥是不带压缩的 65 字节（0x04 开头，后面是 X、Y 各 32 字节），私钥是 32 字节，都是 base64url。
 * 加密用的应用服务端密钥与 VAPID 的密钥都用这一种编码。
 */
import { createECDH, createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { fromBase64url, toBase64url } from './bytes.ts';
import type { VapidKeyPair } from './types.ts';

export const UNCOMPRESSED_POINT_LENGTH = 65;
export const PRIVATE_KEY_LENGTH = 32;

/** 新生成一对密钥，按本包的约定编码（公钥 65 字节、私钥 32 字节，都是 base64url）。 */
export function generateKeyPair(): VapidKeyPair {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: toBase64url(new Uint8Array(ecdh.getPublicKey())),
    privateKey: toBase64url(fixedLength(ecdh.getPrivateKey(), PRIVATE_KEY_LENGTH)),
  };
}

/**
 * 左补齐到固定长度。
 * 私钥是个整数；开头恰好是 0 字节时（大约每 256 个里有一个），Node 24 导出的原始字节会把 0 去掉、少一字节，
 * 而本包（以及浏览器、别的实现）约定私钥固定 32 字节。不补齐的话，约 0.4% 的密钥会被判成不配套。
 */
export function fixedLength(bytes: Uint8Array, length: number): Uint8Array {
  if (bytes.byteLength === length) return bytes;
  if (bytes.byteLength > length) throw new Error('字节序列比要求的长度还长');
  const out = new Uint8Array(length);
  out.set(bytes, length - bytes.byteLength);
  return out;
}

/** 从 base64url 的原始私钥得到一对密钥（公钥由私钥算出）。私钥不合法时返回 null。 */
export function keyPairFromPrivateKey(privateKey: string): VapidKeyPair | null {
  const raw = fromBase64url(privateKey);
  // 固定 32 字节：少了说明开头是 0 的那一位被谁去掉了，多了不是这个曲线的私钥。
  if (raw === null || raw.byteLength !== PRIVATE_KEY_LENGTH) return null;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(raw);
    return { publicKey: toBase64url(new Uint8Array(ecdh.getPublicKey())), privateKey: toBase64url(raw) };
  } catch {
    return null;
  }
}

/** 一对密钥是否配套：长度对、公钥在曲线上、并且正是私钥对应的那个。 */
export function isMatchingKeyPair(pair: VapidKeyPair): boolean {
  const publicKey = fromBase64url(pair.publicKey);
  const privateKey = fromBase64url(pair.privateKey);
  if (publicKey === null || privateKey === null) return false;
  if (publicKey.byteLength !== UNCOMPRESSED_POINT_LENGTH || publicKey[0] !== 0x04) return false;
  return keyPairFromPrivateKey(pair.privateKey)?.publicKey === toBase64url(publicKey);
}

/** 把 65 字节的公钥拆成 JWK。格式不对时返回 null。 */
export function publicJwk(publicKey: string): { kty: 'EC'; crv: 'P-256'; x: string; y: string } | null {
  const point = fromBase64url(publicKey);
  if (point === null || point.byteLength !== UNCOMPRESSED_POINT_LENGTH || point[0] !== 0x04) return null;
  return { kty: 'EC', crv: 'P-256', x: toBase64url(point.subarray(1, 33)), y: toBase64url(point.subarray(33, 65)) };
}

export function privateKeyObject(pair: VapidKeyPair): KeyObject {
  const jwk = publicJwk(pair.publicKey);
  if (jwk === null) throw new Error('公钥格式不对');
  return createPrivateKey({ key: { ...jwk, d: pair.privateKey }, format: 'jwk' });
}

export function publicKeyObject(publicKey: string): KeyObject | null {
  const jwk = publicJwk(publicKey);
  return jwk === null ? null : createPublicKey({ key: jwk, format: 'jwk' });
}
