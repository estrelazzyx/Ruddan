import { createHash, timingSafeEqual } from 'node:crypto';
import type { SecretHasher } from './types.ts';

export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

/** 严格解码 base64url。字母表以外或编码不规范的输入一律返回 null。 */
export function fromBase64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const decoded = Buffer.from(text, 'base64url');
  // 解码后再编码必须还原，否则说明输入带有冗余的尾随位，或不是规范写法。
  if (toBase64url(new Uint8Array(decoded)) !== text) return null;
  return new Uint8Array(decoded);
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  // 长度不同直接判否。配对码与令牌的长度是固定的，这一点不构成有用的信息。
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * 生产用的哈希器。
 * 配对码与令牌都是高熵的随机值（令牌 256 位、配对码 50 位），不指望靠哈希变慢来抵抗穷举，
 * 穷举由服务端按尝试次数限流来挡，所以这里用 SHA-256 就够了。
 */
export const secretHasher: SecretHasher = {
  hashSecret: sha256,
  constantTimeEqual: constantTimeEqualString,
};
