/**
 * base64url 的编解码，以及地址的判断。
 * 浏览器把订阅密钥交给应用时，有的实现给的是标准 base64（带 + / =），所以两种都认，一律转成 base64url。
 */
export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

const BASE64_PATTERN = /^[A-Za-z0-9+/_-]*={0,2}$/;

/** 解码。字母表不对、或长度不可能是 base64 时返回 null。 */
export function fromBase64url(value: string): Uint8Array | null {
  if (value.length === 0 || !BASE64_PATTERN.test(value)) return null;
  const normalized = value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  if (normalized.length % 4 === 1) return null;
  return new Uint8Array(Buffer.from(normalized, 'base64url'));
}

/** 回环地址。本机调试用的 http 推送服务只允许在这个地址上。 */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

export function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
