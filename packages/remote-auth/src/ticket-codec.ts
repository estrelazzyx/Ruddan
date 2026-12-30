import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { fromBase64url, toBase64url } from './secrets.ts';
import type { TicketCodec } from './types.ts';

/** 版本号放在票据的第一个字节，将来换格式时据此拒绝旧票据。 */
const VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
/** 票据是一次性的、只用来建立一条连接，不需要活得太久。 */
const MAX_TTL_MS = 5 * 60_000;
// 附加认证数据：密文与用途、版本绑定，别处加密的同一把密钥的密文拿过来也解不开。
const AAD = Buffer.from(`marina-ticket-v${VERSION}`, 'utf8');

export interface TicketCodecOptions {
  /** 32 字节的密钥，或它的 base64url 形式。 */
  key: Uint8Array | string;
  /** 时钟，毫秒。 */
  now?: () => number;
}

function resolveKey(key: Uint8Array | string): Uint8Array {
  const raw = typeof key === 'string' ? fromBase64url(key) : key;
  if (raw === null || raw.length !== KEY_LENGTH) throw new Error('票据密钥必须是 32 字节，或它的 base64url 形式');
  return raw;
}

/**
 * 短时票据的编解码：AES-256-GCM，格式为「版本号 + 12 字节随机 IV + 密文 + 16 字节认证标签」。
 * 票据是不透明的：不看内容也能确认它没被改过、没过期。
 */
export function createTicketCodec(options: TicketCodecOptions): TicketCodec {
  const key = Buffer.from(resolveKey(options.key));
  const now = options.now ?? Date.now;

  return {
    issue: (claims, ttlMs) => {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
        throw new Error(`票据有效期必须大于 0 且不超过 ${MAX_TTL_MS} 毫秒`);
      }
      const at = now();
      const limit = at + ttlMs;
      // 过期时间以这里为准：调用方给的 exp 只能更短，不能更长。
      const claimed = claims['exp'];
      const exp = typeof claimed === 'number' && claimed < limit ? claimed : limit;
      const payload = Buffer.from(JSON.stringify({ ...claims, iat: at, exp }), 'utf8');
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(AAD);
      const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
      return toBase64url(
        Buffer.concat([Buffer.from([VERSION]), iv, ciphertext, cipher.getAuthTag()]),
      );
    },

    redeem: (token) => {
      const raw = fromBase64url(token);
      if (raw === null || raw.length < 1 + IV_LENGTH + TAG_LENGTH || raw[0] !== VERSION) return null;
      const frame = Buffer.from(raw);
      const iv = frame.subarray(1, 1 + IV_LENGTH);
      const tag = frame.subarray(frame.length - TAG_LENGTH);
      const ciphertext = frame.subarray(1 + IV_LENGTH, frame.length - TAG_LENGTH);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAAD(AAD);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
        const parsed: unknown = JSON.parse(plaintext);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
        const claims = parsed as Record<string, unknown>;
        if (typeof claims['exp'] !== 'number' || claims['exp'] <= now()) return null;
        return claims;
      } catch {
        // 认证标签不符、密钥不对、内容不是 JSON，都当作无效票据。
        return null;
      }
    },
  };
}
