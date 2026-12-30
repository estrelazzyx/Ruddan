/**
 * Web Push 的消息加密（RFC 8291），内容编码 aes128gcm（RFC 8188）。
 *
 * 浏览器登记订阅时给出两个密钥：p256dh（它的公钥）与 auth。服务端每次用一对椭圆曲线密钥算出共享密钥，
 * 再用 auth 调整，最后以 AES-128-GCM 加密。只有那个浏览器能解开。
 */
import { createCipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { concat, fromBase64url } from './bytes.ts';
import { UNCOMPRESSED_POINT_LENGTH, generateKeyPair, keyPairFromPrivateKey } from './p256.ts';
import { WebPushError, type VapidKeyPair } from './types.ts';

const AUTH_MIN_LENGTH = 16;
const SALT_LENGTH = 16;
const TAG_LENGTH = 16;
const CONTENT_ENCODING = 'aes128gcm';
/** 记录大小的默认值。推送服务与浏览器普遍按 4096 处理。 */
export const DEFAULT_RECORD_SIZE = 4096;
/** 一条推送最多带多少字节的内容：记录大小减去认证标签（16）与两个填充字节。 */
export const MAX_PAYLOAD_BYTES = DEFAULT_RECORD_SIZE - TAG_LENGTH - 2;

export interface PushKeys {
  p256dh: string;
  auth: string;
}

export interface EncryptedPayload {
  /** 请求体：盐、记录大小、密钥标识的长度、服务端公钥，然后是密文（末尾是认证标签）。 */
  body: Uint8Array;
  contentEncoding: typeof CONTENT_ENCODING;
  bytes: number;
}

export interface EncryptOptions {
  /** 应用服务端的密钥对。不给就每次新生成一对（RFC 8291 两种都允许）。 */
  serverKeys?: VapidKeyPair;
  /** 盐，16 字节。测试里注入以得到确定的结果。 */
  salt?: Uint8Array;
  recordSize?: number;
}

/** HKDF（RFC 5869）：先以 salt 提取，再按 info 展开。 */
function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', ikm, salt, info, length));
}

/** RFC 8188 里派生密钥用的 info 串：「Content-Encoding: 」加编码名，末尾补一个 0 字节。 */
function contentEncodingInfo(encoding: string): Uint8Array {
  return concat(new Uint8Array(Buffer.from(`Content-Encoding: ${encoding}`, 'utf8')), new Uint8Array([0]));
}

/**
 * 加密一条内容。
 * 密钥不合法、内容太大都抛 WebPushError；错误信息里不含任何密钥材料。
 */
export function encryptPayload(payload: Uint8Array, keys: PushKeys, options: EncryptOptions = {}): EncryptedPayload {
  const uaPublic = fromBase64url(keys.p256dh);
  const auth = fromBase64url(keys.auth);
  if (uaPublic === null || uaPublic.byteLength !== UNCOMPRESSED_POINT_LENGTH || uaPublic[0] !== 0x04) {
    throw new WebPushError('invalid_keys', 'p256dh 必须是不带压缩的 P-256 公钥，65 字节');
  }
  if (auth === null || auth.byteLength < AUTH_MIN_LENGTH) {
    throw new WebPushError('invalid_keys', 'auth 至少要有 16 字节');
  }
  const recordSize = options.recordSize ?? DEFAULT_RECORD_SIZE;
  const limit = recordSize - TAG_LENGTH - 2;
  if (limit < 1) throw new WebPushError('payload_too_large', '记录大小太小了');
  if (payload.byteLength > limit) {
    throw new WebPushError('payload_too_large', `内容太大：${payload.byteLength} 字节，上限是 ${limit} 字节`);
  }

  const server = options.serverKeys === undefined ? generateKeyPair() : keyPairFromPrivateKey(options.serverKeys.privateKey);
  if (server === null) throw new WebPushError('invalid_vapid', '应用服务端的私钥不合法，应当是 32 字节');
  const serverPublic = fromBase64url(server.publicKey);
  const serverPrivate = fromBase64url(server.privateKey);
  if (serverPublic === null || serverPrivate === null) throw new WebPushError('invalid_vapid', '应用服务端的密钥不合法');

  // 1. 椭圆曲线 Diffie-Hellman：服务端私钥与**浏览器的**公钥。两边各拿自己的私钥和对方的公钥，算出同一个共享密钥。
  let shared: Uint8Array;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(serverPrivate);
    shared = new Uint8Array(ecdh.computeSecret(uaPublic));
  } catch {
    throw new WebPushError('invalid_keys', 'p256dh 不是曲线上的点');
  }
  // 2. 用浏览器的 auth 调整共享密钥：以 auth 为盐提取，再按 key_info 展开。key_info 把两边的公钥都绑进去。
  const keyInfo = concat(new Uint8Array(Buffer.from('WebPush: info', 'utf8')), new Uint8Array([0]), uaPublic, serverPublic);
  const ikm = hkdf(shared, auth, keyInfo, 32);
  // 3. 每条消息一个随机盐，从 ikm 派生出这一条的内容密钥与初始向量。
  const salt = options.salt === undefined ? new Uint8Array(randomBytes(SALT_LENGTH)) : options.salt;
  if (salt.byteLength !== SALT_LENGTH) throw new WebPushError('invalid_keys', '盐必须是 16 字节');
  const cek = hkdf(ikm, salt, contentEncodingInfo(CONTENT_ENCODING), 16);
  const nonce = hkdf(ikm, salt, contentEncodingInfo('nonce'), 12);

  // 4. 明文的最后是填充分隔符 0x02：之后没有内容、也没有填充。
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = cipher.update(concat(payload, new Uint8Array([0x02])));
  cipher.final();
  const recordSizeBytes = new Uint8Array(4);
  new DataView(recordSizeBytes.buffer).setUint32(0, recordSize);

  const body = concat(
    salt,
    recordSizeBytes,
    new Uint8Array([serverPublic.byteLength]),
    serverPublic,
    new Uint8Array(ciphertext),
    new Uint8Array(cipher.getAuthTag()),
  );
  return { body, contentEncoding: CONTENT_ENCODING, bytes: body.byteLength };
}
