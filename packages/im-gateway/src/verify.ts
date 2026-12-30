/**
 * 六个平台的入站校验（FR-ORG-07）。
 *
 * HTTP 服务使用 receivePlatform 进行平台和应用身份校验。这里也保留原有纯函数供内部调用。
 * 测试使用本地构造的请求和官方协议资料，未接入真实租户。
 *
 * 这是纯函数：给定请求头、查询串、原始请求体和密钥，返回校验结果。不接收请求、不开长连接。
 * 带时间戳的平台都做防重放：超出允许的偏差就拒绝。比较一律用恒定时间。
 */
import {
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';

export type Platform = 'slack' | 'discord' | 'telegram' | 'feishu' | 'dingtalk' | 'wecom';

export interface PlatformSecret {
  platform: Platform;
  /** Slack 的 signing secret；Telegram 的 secret token；钉钉机器人用 secret 做 HMAC 的密钥；飞书的 encrypt key。 */
  secret?: string;
  /** Discord 的 Ed25519 公钥，十六进制。 */
  publicKey?: string;
  /** 飞书明文回调的 verification token；企业微信回调的 token。 */
  token?: string;
  /** 企业微信的 EncodingAESKey。 */
  encodingAesKey?: string;
}

export interface InboundRequest {
  headers: Readonly<Record<string, string>>;
  /** 已做一次 URL 解码。企业微信的签名在这里。 */
  query?: Readonly<Record<string, string>>;
  body: Uint8Array;
}

export type VerifyFailure = 'unconfigured' | 'bad-signature' | 'stale-timestamp' | 'malformed' | 'decrypt-failed';

export type VerifyResult =
  /** payload 是校验（必要时还有解密）之后的 JSON 文本。 */
  | { ok: true; payload: string }
  | { ok: false; reason: VerifyFailure; detail: string };

export interface VerifyOptions {
  /** 本机绑定的会话范围。钉钉按钮不提供原聊天地址，须从已投递的卡片标识核对。 */
  chatIds?: readonly string[];
  /** 毫秒时间戳，默认取当前时间。 */
  now?: number;
  /** 时间戳允许的偏差，毫秒。默认 5 分钟；钉钉默认 1 小时。 */
  toleranceMs?: number;
}

export const DEFAULT_TOLERANCE_MS = 5 * 60_000;
/** 钉钉企业内部应用机器人 HTTP 回调的时间窗口。 */
export const DINGTALK_TOLERANCE_MS = 60 * 60_000;

const utf8 = new TextDecoder('utf-8');

function header(request: InboundRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

function fail(reason: VerifyFailure, detail: string): VerifyResult {
  return { ok: false, reason, detail };
}

/** 恒定时间比较两个字符串。 */
function same(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const hmacHex = (secret: string, text: string): string =>
  createHmac('sha256', secret).update(text, 'utf8').digest('hex');

function stale(now: number, timestampMs: number, toleranceMs: number): boolean {
  return !Number.isSafeInteger(timestampMs) || !Number.isFinite(now) || !Number.isFinite(toleranceMs)
    || Math.abs(now - timestampMs) > toleranceMs;
}

function seconds(timestamp: string): number | null {
  return /^\d+$/.test(timestamp) ? Number(timestamp) * 1000 : null;
}

/** Slack：对 `v0:时间戳:请求体` 做 HMAC-SHA256。 */
export function signSlack(secret: string, timestamp: string, body: Uint8Array): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex')}`;
}

export function verifySlack(secret: string, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  if (!secret) return fail('unconfigured', 'Slack 需要配置 signing secret');
  const timestamp = header(request, 'x-slack-request-timestamp') ?? '';
  const at = seconds(timestamp);
  if (at === null) return fail('malformed', '缺少 X-Slack-Request-Timestamp');
  if (stale(options.now ?? Date.now(), at, options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
    return fail('stale-timestamp', 'X-Slack-Request-Timestamp 超出了允许的偏差');
  }
  const given = header(request, 'x-slack-signature') ?? '';
  if (!same(given, signSlack(secret, timestamp, request.body))) return fail('bad-signature', 'X-Slack-Signature 对不上');
  return { ok: true, payload: utf8.decode(request.body) };
}

/** Discord：对 `时间戳 + 请求体` 做 Ed25519 验签。 */
export function verifyDiscord(publicKeyHex: string, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  const timestamp = header(request, 'x-signature-timestamp') ?? '';
  const at = seconds(timestamp);
  if (at === null) return fail('malformed', '缺少 X-Signature-Timestamp');
  if (stale(options.now ?? Date.now(), at, options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
    return fail('stale-timestamp', 'X-Signature-Timestamp 超出了允许的偏差');
  }
  const signature = header(request, 'x-signature-ed25519') ?? '';
  if (!/^[0-9a-fA-F]{128}$/.test(signature)) return fail('bad-signature', 'X-Signature-Ed25519 不是 64 字节的十六进制');
  // 公钥是 32 字节的原始密钥，按 SPKI 的固定前缀拼成 DER。
  const publicBytes = /^[0-9a-fA-F]{64}$/.test(publicKeyHex) ? Buffer.from(publicKeyHex, 'hex') : null;
  if (publicBytes === null) return fail('unconfigured', 'Discord 公钥不是 32 字节的十六进制');
  let key;
  try {
    key = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicBytes]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return fail('unconfigured', 'Discord 公钥不是合法的 Ed25519 公钥');
  }
  const valid = verifySignature(
    null,
    Buffer.concat([Buffer.from(timestamp, 'utf8'), request.body]),
    key,
    Buffer.from(signature, 'hex'),
  );
  return valid ? { ok: true, payload: utf8.decode(request.body) } : fail('bad-signature', '签名对不上');
}

/** Telegram：请求头里的 secret token 与配置的一致。 */
export function verifyTelegram(secretToken: string, request: InboundRequest): VerifyResult {
  if (!secretToken) return fail('unconfigured', 'Telegram 需要配置 secret token');
  const given = header(request, 'x-telegram-bot-api-secret-token') ?? '';
  return same(given, secretToken)
    ? { ok: true, payload: utf8.decode(request.body) }
    : fail('bad-signature', 'X-Telegram-Bot-Api-Secret-Token 对不上');
}

/** AES 密钥的两种写法都认：43 位 base64（补一个 = 解出 32 字节），或者本身就是 32 个字符。 */
function aesKey(encoding: string): Buffer | null {
  const decoded = Buffer.from(`${encoding}=`, 'base64');
  if (decoded.byteLength === 32) return decoded;
  const raw = Buffer.from(encoding, 'utf8');
  return raw.byteLength === 32 ? raw : null;
}

function ciphertext(value: string): Buffer {
  const data = Buffer.from(value, 'base64');
  if (!data.length || data.toString('base64') !== value) throw new Error('密文格式无效');
  return data;
}

/** 飞书 Encrypt Key 取 SHA-256，密文解码后的前 16 字节为每条消息独立的 IV。 */
export function decryptFeishu(encryptKey: string, encryptedBase64: string): string {
  if (!encryptKey) throw new Error('缺少 Encrypt Key');
  const data = ciphertext(encryptedBase64);
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const decipher = createDecipheriv('aes-256-cbc', key, data.subarray(0, 16));
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]));
}

export function verifyFeishu(config: PlatformSecret, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  const timestamp = header(request, 'x-lark-request-timestamp') ?? '';
  const nonce = header(request, 'x-lark-request-nonce') ?? '';
  if (config.secret !== undefined && config.secret.length > 0) {
    const at = seconds(timestamp);
    if (at === null || !nonce) return fail('malformed', '缺少飞书时间戳或随机串');
    if (stale(options.now ?? Date.now(), at, options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
      return fail('stale-timestamp', 'X-Lark-Request-Timestamp 超出了允许的偏差');
    }
    // 签名是对「时间戳 + 随机串 + encrypt key + 请求体」做的 SHA-256。
    const expected = createHash('sha256')
      .update(`${timestamp}${nonce}${config.secret}`, 'utf8')
      .update(request.body)
      .digest('hex');
    if (!same((header(request, 'x-lark-signature') ?? '').toLowerCase(), expected)) {
      return fail('bad-signature', 'X-Lark-Signature 对不上');
    }
    let encrypted: unknown;
    try {
      encrypted = (JSON.parse(utf8.decode(request.body)) as { encrypt?: unknown }).encrypt;
    } catch {
      return fail('malformed', '请求体不是 JSON');
    }
    if (typeof encrypted !== 'string') return fail('malformed', '请求体里没有 encrypt 字段');
    try {
      return { ok: true, payload: decryptFeishu(config.secret, encrypted) };
    } catch {
      return fail('decrypt-failed', '解不开请求体，encrypt key 可能不对');
    }
  }
  if (config.token !== undefined && config.token.length > 0) {
    // 明文回调：只核对请求体里的 verification token。
    let token: unknown;
    try {
      const data = JSON.parse(utf8.decode(request.body)) as { header?: { token?: unknown }; token?: unknown };
      token = data.header ? data.header.token : data.token;
    } catch {
      return fail('malformed', '请求体不是 JSON');
    }
    if (typeof token !== 'string' || !same(token, config.token)) return fail('bad-signature', 'verification token 对不上');
    return { ok: true, payload: utf8.decode(request.body) };
  }
  return fail('unconfigured', '飞书需要配置 encrypt key 或 verification token');
}

/** 钉钉机器人 HTTP 回调的签名。新服务只从请求头读取 timestamp 和 sign。 */
export function signDingTalk(secret: string, timestamp: string): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`, 'utf8').digest('base64');
}

export function verifyDingTalk(secret: string, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  if (!secret) return fail('unconfigured', '钉钉需要配置 appSecret');
  // 旧版内部调用传入 query，新版 HTTP 接入使用严格的 dingtalkAdapter。
  const useHeader = header(request, 'timestamp') !== undefined || header(request, 'sign') !== undefined;
  const timestamp = (useHeader ? header(request, 'timestamp') : request.query?.timestamp) ?? '';
  const at = /^\d+$/.test(timestamp) ? Number(timestamp) : null;
  if (at === null) return fail('malformed', '没有 timestamp');
  if (stale(options.now ?? Date.now(), at, options.toleranceMs ?? DINGTALK_TOLERANCE_MS)) {
    return fail('stale-timestamp', '时间戳超出了允许的偏差');
  }
  const given = (useHeader ? header(request, 'sign') : request.query?.sign) ?? '';
  return same(given, signDingTalk(secret, timestamp))
    ? { ok: true, payload: utf8.decode(request.body) }
    : fail('bad-signature', 'sign 对不上');
}

/** 企业微信：AES-256-CBC，32 字节的填充；明文是 16 字节随机串 + 4 字节长度 + 消息 + 应用标识。 */
export function decryptWecom(encodingAesKey: string, encryptedBase64: string): { message: string; appId: string } {
  const key = aesKey(encodingAesKey);
  if (key === null) throw new Error('EncodingAESKey 不是 32 字节');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([
    decipher.update(ciphertext(encryptedBase64)),
    decipher.final(),
  ]);
  // 填充是 32 字节一组的 PKCS#7，Node 自带的去填充只认 16 字节一组，所以手工去掉。
  const pad = padded[padded.byteLength - 1];
  if (pad === undefined || pad < 1 || pad > 32 || pad > padded.byteLength) throw new Error('填充不合法');
  if (padded.length % 32 || !timingSafeEqual(padded.subarray(-pad), Buffer.alloc(pad, pad))) throw new Error('填充不合法');
  const plain = padded.subarray(0, padded.byteLength - pad);
  if (plain.length < 20) throw new Error('消息不完整');
  const length = plain.readUInt32BE(16);
  if (20 + length > plain.length) throw new Error('消息长度不合法');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const message = decoder.decode(plain.subarray(20, 20 + length));
  return { message, appId: decoder.decode(plain.subarray(20 + length)) };
}

export function verifyWecom(config: PlatformSecret, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  if (!config.token || !config.encodingAesKey) {
    return fail('unconfigured', '企业微信需要配置 token 和 EncodingAESKey');
  }
  const timestamp = request.query?.timestamp ?? '';
  const nonce = request.query?.nonce ?? '';
  let encrypted: unknown = request.query?.echostr;
  if (encrypted === undefined) {
    try {
      encrypted = (JSON.parse(utf8.decode(request.body)) as { encrypt?: unknown }).encrypt;
    } catch {
      return fail('malformed', '请求体不是 JSON');
    }
  } else if (request.body.length > 0) {
    return fail('malformed', '企业微信验证请求不能同时携带消息');
  }
  const at = seconds(timestamp);
  if (typeof encrypted !== 'string' || !encrypted || at === null || !nonce) return fail('malformed', '缺少企业微信签名参数');
  if (stale(options.now ?? Date.now(), at, options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
    return fail('stale-timestamp', '时间戳超出了允许的偏差');
  }
  // security-allow(weak-hash): 企业微信的 msg_signature 规定用 SHA-1，这里只是照算后做比较，不用它保护任何东西
  const expected = createHash('sha1')
    .update([config.token, timestamp, nonce, encrypted].sort().join(''), 'utf8')
    .digest('hex');
  if (!same(request.query?.msg_signature ?? '', expected)) return fail('bad-signature', 'msg_signature 对不上');
  try {
    return { ok: true, payload: decryptWecom(config.encodingAesKey, encrypted).message };
  } catch {
    return fail('decrypt-failed', '解不开请求体，EncodingAESKey 可能不对');
  }
}

/** 按平台分发。密钥没配置时报 unconfigured，不会悄悄放行。 */
export function verifyInbound(config: PlatformSecret, request: InboundRequest, options: VerifyOptions = {}): VerifyResult {
  switch (config.platform) {
    case 'slack':
      return config.secret ? verifySlack(config.secret, request, options) : fail('unconfigured', 'Slack 需要配置 signing secret');
    case 'discord':
      return config.publicKey
        ? verifyDiscord(config.publicKey, request, options)
        : fail('unconfigured', 'Discord 需要配置公钥');
    case 'telegram':
      return config.secret ? verifyTelegram(config.secret, request) : fail('unconfigured', 'Telegram 需要配置 secret token');
    case 'feishu':
      return verifyFeishu(config, request, options);
    case 'dingtalk':
      return config.secret ? verifyDingTalk(config.secret, request, options) : fail('unconfigured', '钉钉需要配置 secret');
    case 'wecom':
      return verifyWecom(config, request, options);
  }
}
