/**
 * VAPID（RFC 8292）：应用服务端向推送服务表明身份。
 * 每次请求带一个 Authorization: vapid t=<JWT>, k=<公钥>。JWT 用 ES256 签名，有效期不超过 12 小时。
 */
import { sign, verify } from 'node:crypto';
import { toBase64url } from './bytes.ts';
import { generateKeyPair, isMatchingKeyPair, privateKeyObject, publicKeyObject } from './p256.ts';
import { WebPushError, type VapidKeyPair } from './types.ts';

/** RFC 8292 规定 exp 与现在相差不得超过 12 小时。 */
export const VAPID_MAX_TTL_SECONDS = 12 * 60 * 60;
/** 默认有效期。短一点更稳妥：每条推送都会新生成一个。 */
export const VAPID_DEFAULT_TTL_SECONDS = 4 * 60 * 60;

export interface VapidAuthorizationInput {
  /** 订阅的 endpoint。只取它的来源（协议与主机）放进 JWT 的 aud。 */
  endpoint: string;
  vapid: VapidKeyPair;
  /** 联系方式：mailto: 地址或 https 地址。 */
  subject: string;
  /** 距现在多少秒过期，默认 4 小时，最多 12 小时。 */
  expiresInSeconds?: number;
  now?: number;
}

/** 生成一对新的 VAPID 密钥。 */
export const generateVapidKeyPair = generateKeyPair;

/** 检查一对 VAPID 密钥是否配套。不合法时抛 WebPushError。 */
export function validateVapidKeyPair(vapid: VapidKeyPair): void {
  if (!isMatchingKeyPair(vapid)) {
    throw new WebPushError('invalid_vapid', 'VAPID 密钥不合法：公钥应当是 65 字节，私钥应当是 32 字节，并且配套');
  }
}

function base64urlJson(value: unknown): string {
  return toBase64url(new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8')));
}

/** endpoint 的来源（协议与主机，主机带非默认端口）。不是 http(s) 地址就抛错。 */
export function originOf(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new WebPushError('invalid_endpoint', 'endpoint 不是一个合法的地址');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WebPushError('invalid_endpoint', 'endpoint 必须是 http 或 https 地址');
  }
  return `${url.protocol}//${url.host}`;
}

/** 生成这一条请求的 Authorization 头。 */
export function createVapidAuthorization(input: VapidAuthorizationInput): { authorization: string; token: string } {
  validateVapidKeyPair(input.vapid);
  const subject = input.subject.trim();
  if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject) && !/^https:\/\/\S+$/.test(subject)) {
    throw new WebPushError('invalid_vapid', 'VAPID 的 subject 必须是 mailto: 地址或 https 地址');
  }
  const aud = originOf(input.endpoint);
  const now = input.now ?? Date.now();
  const requested = input.expiresInSeconds ?? VAPID_DEFAULT_TTL_SECONDS;
  // 超过 12 小时的一律压到 12 小时；不是有限数的用默认值。
  const ttl = Number.isFinite(requested)
    ? Math.min(Math.max(1, Math.floor(requested)), VAPID_MAX_TTL_SECONDS)
    : VAPID_DEFAULT_TTL_SECONDS;
  const header = base64urlJson({ alg: 'ES256', typ: 'JWT' });
  const payload = base64urlJson({ aud, exp: Math.floor(now / 1000) + ttl, sub: subject });
  const signingInput = `${header}.${payload}`;
  // ES256 的签名是 r 与 s 各 32 字节拼起来（不是 DER）。
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyObject(input.vapid),
    dsaEncoding: 'ieee-p1363',
  });
  const token = `${signingInput}.${toBase64url(new Uint8Array(signature))}`;
  return { token, authorization: `vapid t=${token}, k=${input.vapid.publicKey}` };
}

/** 验证一个 JWT：签名要对、没有过期。返回它的声明；任何一项不对都返回 null。 */
export function verifyVapidToken(
  token: string,
  publicKey: string,
  options: { now?: number; origin?: string } = {},
): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const key = publicKeyObject(publicKey);
  if (key === null) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const signature = Buffer.from(parts[2] ?? '', 'base64url');
  // 签名必须是 64 字节：DER 编码的签名不接受。
  if (signature.byteLength !== 64) return null;
  const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, signature);
  if (!ok) return null;
  if (typeof claims['exp'] !== 'number' || claims['exp'] <= Math.floor((options.now ?? Date.now()) / 1000)) return null;
  if (options.origin !== undefined && claims['aud'] !== options.origin) return null;
  return claims;
}
