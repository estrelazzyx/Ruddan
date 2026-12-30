/**
 * 给测试用的小工具：像浏览器那样生成密钥、解开推送内容、假的推送服务。
 *
 * 解密这一侧故意用 WebCrypto 另写一遍（RFC 8291 的接收方流程），不与被测的加密共用代码：
 * 两边能互通，才说明密钥协商、密钥派生与记录布局都是对的。
 */
import { randomBytes, webcrypto } from 'node:crypto';
import { concat, toBase64url, utf8 } from './bytes.ts';
import type { FetchLike, PushSubscription, VapidKeyPair } from './types.ts';
import { verifyVapidToken } from './vapid.ts';

export interface BrowserKeys {
  keys: { p256dh: string; auth: string };
  privateKey: webcrypto.CryptoKey;
  publicRaw: Uint8Array;
  authBytes: Uint8Array;
}

/** 像浏览器那样（用 WebCrypto）生成一对密钥与一个 auth。 */
export async function createBrowserKeys(): Promise<BrowserKeys> {
  const subtle = webcrypto.subtle;
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const authBytes = new Uint8Array(randomBytes(16));
  return {
    keys: { p256dh: toBase64url(publicRaw), auth: toBase64url(authBytes) },
    privateKey: pair.privateKey,
    publicRaw,
    authBytes,
  };
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const subtle = webcrypto.subtle;
  const key = await subtle.importKey('raw', Buffer.from(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.from(salt), info: Buffer.from(info) }, key, length * 8));
}

/** 接收方流程（RFC 8291 第 4 节与 RFC 8188 第 3 节），用 WebCrypto 实现。 */
export async function decryptAsBrowser(body: Uint8Array, browser: BrowserKeys): Promise<Uint8Array> {
  const subtle = webcrypto.subtle;
  const salt = body.subarray(0, 16);
  const idlen = body[20] ?? 0;
  const serverPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const serverKey = await subtle.importKey('raw', Buffer.from(serverPublic), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: serverKey }, browser.privateKey, 256));
  const ikm = await hkdf(
    shared,
    browser.authBytes,
    concat(utf8('WebPush: info'), new Uint8Array([0]), browser.publicRaw, serverPublic),
    32,
  );
  const cek = await hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = await hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const key = await subtle.importKey('raw', Buffer.from(cek), 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(nonce) }, key, Buffer.from(ciphertext)));
}

/** 一次请求的记录大小（请求体第 16 到 20 字节）。 */
export function recordSizeOf(body: Uint8Array): number {
  return Buffer.from(body.subarray(16, 20)).readUInt32BE(0);
}

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type FakeAnswer = { status: number; retryAfter?: string } | 'hang';

export interface FakePushService {
  fetch: FetchLike;
  readonly requests: RecordedRequest[];
  /** 接下来怎么回答。'hang' 表示一直不回应。 */
  respond(next: (request: RecordedRequest, index: number) => FakeAnswer): void;
  request(index: number): RecordedRequest;
}

/** 假的推送服务：记下每个请求，按设定回答。 */
export function createFakePushService(): FakePushService {
  const requests: RecordedRequest[] = [];
  let responder: (request: RecordedRequest, index: number) => FakeAnswer = () => ({ status: 201 });
  return {
    requests,
    respond(next) {
      responder = next;
    },
    request(index) {
      const found = requests[index];
      if (found === undefined) throw new Error(`没有第 ${index + 1} 个请求`);
      return found;
    },
    fetch: async (url, init) => {
      const index = requests.length;
      const request: RecordedRequest = { url, headers: { ...init.headers }, body: new Uint8Array(init.body) };
      requests.push(request);
      const answer = responder(request, index);
      if (answer === 'hang') return new Promise<never>(() => {});
      return { status: answer.status, headers: { get: (name) => (name.toLowerCase() === 'retry-after' && answer.retryAfter !== undefined ? answer.retryAfter : null) } };
    },
  };
}

export function subscription(id: string, browser: BrowserKeys, origin = 'https://push.example.com'): PushSubscription {
  return {
    id,
    endpoint: `${origin}/subscribe/${id}`,
    keys: { ...browser.keys },
    deviceId: null,
    createdAt: 1,
    expiresAt: null,
  };
}

export const MAILTO = 'mailto:admin@example.com';

/** 取出请求里 JWT 的声明并核对签名；签名不对时抛错。 */
export function claimsOf(request: RecordedRequest, vapid: VapidKeyPair): Record<string, unknown> {
  const header = request.headers['Authorization'] ?? '';
  const match = /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(header);
  if (match === null) throw new Error(`Authorization 头的格式不对：${header.slice(0, 20)}`);
  if (match[2] !== vapid.publicKey) throw new Error('k 不是服务端的公钥');
  const claims = verifyVapidToken(match[1] ?? '', vapid.publicKey, { now: 0 });
  if (claims === null) throw new Error('JWT 的签名或声明不对');
  return claims;
}
