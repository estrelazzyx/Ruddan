/**
 * 签名资源地址（FR-SEC-05）：一个令牌只对一个文件标识有效，到期失效。
 *
 * 令牌里只有调用方给的文件标识和过期时间，不放本机的绝对路径；密钥由调用方持有，不落盘、不写日志。
 * 校验的顺序是先验签、再看形状、再看有效期、最后比对文件：没有通过验签的令牌得不到任何其他信息。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 密钥的最短字节数。低于这个长度直接拒绝签发，避免用空密钥或弱密钥「签」出形同虚设的地址。 */
export const MIN_KEY_BYTES = 16;

export interface ResourceGrant {
  /** 文件标识。是不透明的字符串，不能是本机的绝对路径。 */
  fileId: string;
  /** 过期时刻（毫秒时间戳），到达即失效。 */
  expiresAt: number;
}

export interface VerifyOptions {
  /** 调用方想访问的文件。与令牌里的不一致就拒绝。 */
  fileId: string;
  now?: number;
}

export type VerifyFailure = 'malformed' | 'bad-signature' | 'expired' | 'file-mismatch';

export type VerifyResult =
  | { ok: true; fileId: string; expiresAt: number }
  | { ok: false; reason: VerifyFailure };

const MAX_FILE_ID_LENGTH = 512;

function assertKey(key: Uint8Array): void {
  if (!(key.byteLength >= MIN_KEY_BYTES)) {
    throw new TypeError(`签名密钥至少要有 ${MIN_KEY_BYTES} 个字节`);
  }
}

/** 文件标识必须是不透明的：绝对路径会把本机的目录结构带进令牌，而令牌会出现在地址里。 */
function assertFileId(fileId: string): void {
  const looksAbsolute = fileId.startsWith('/') || /^[A-Za-z]:[\\/]/.test(fileId);
  if (fileId.length === 0 || fileId.length > MAX_FILE_ID_LENGTH || looksAbsolute) {
    throw new TypeError('文件标识必须是不透明的短字符串，不能是绝对路径');
  }
}

function mac(key: Uint8Array, payload: string): string {
  return createHmac('sha256', key).update(payload, 'utf8').digest('base64url');
}

/** 生成一把适合做签名密钥的随机密钥（32 字节）。 */
export function createResourceKey(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

export function signResource(key: Uint8Array, grant: ResourceGrant): string {
  assertKey(key);
  assertFileId(grant.fileId);
  const payload = Buffer.from(JSON.stringify({ f: grant.fileId, e: grant.expiresAt })).toString('base64url');
  return `${payload}.${mac(key, payload)}`;
}

export function verifyResource(key: Uint8Array, token: string, options: VerifyOptions): VerifyResult {
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return { ok: false, reason: 'malformed' };
  const payload = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = mac(key, payload);
  if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'))) {
    return { ok: false, reason: 'bad-signature' };
  }
  let body: { f?: unknown; e?: unknown };
  try {
    body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { f?: unknown; e?: unknown };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof body?.f !== 'string' || typeof body.e !== 'number' || !Number.isFinite(body.e)) {
    return { ok: false, reason: 'malformed' };
  }
  const fileId: string = body.f;
  const expiresAt: number = body.e;
  if ((options.now ?? Date.now()) >= expiresAt) return { ok: false, reason: 'expired' };
  if (fileId !== options.fileId) return { ok: false, reason: 'file-mismatch' };
  return { ok: true, fileId, expiresAt };
}
