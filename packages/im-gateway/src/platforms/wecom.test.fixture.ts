/** 企业微信合成回调，仅供协议与主机回环测试共同使用。 */
import { createCipheriv, createHash } from 'node:crypto';
import type { CallbackRequest, PlatformConfig } from './types.ts';

const key = Buffer.from('0123456789abcdef0123456789abcdef');
export const config = {
  platform: 'wecom', corpId: 'example-company', agentId: '1000018',
  token: 'synthetic-token', encodingAesKey: key.toString('base64').slice(0, -1), corpSecret: 'test-only-key+&=',
} satisfies PlatformConfig;
export const now = 1_700_000_000_000;
export const envelope = (body: string) => `<xml>
  <ToUserName><![CDATA[${config.corpId}]]></ToUserName>
  <AgentID><![CDATA[${config.agentId}]]></AgentID>
  ${body}
</xml>`;

/** 仅使用合成值，根据企业微信协议单独构造发送方数据。 */
export function encrypted(clear: string, receiver = config.corpId): string {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(Buffer.byteLength(clear));
  const data = Buffer.concat([Buffer.alloc(16, 65), size, Buffer.from(clear), Buffer.from(receiver)]);
  const pad = 32 - data.length % 32;
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.update(Buffer.alloc(pad, pad)), cipher.final()]).toString('base64');
}

export function signed(ciphertext: string, echo = false, sentAt = now): CallbackRequest {
  const timestamp = String(Math.floor(sentAt / 1000));
  const nonce = '086420';
  // security-allow(weak-hash): 企业微信回调协议规定使用 SHA-1，测试模拟同一协议的发送方。
  const signature = createHash('sha1').update([ciphertext, nonce, timestamp, config.token].sort().join('')).digest('hex');
  return {
    method: echo ? 'GET' : 'POST', headers: {},
    query: { timestamp, nonce, msg_signature: signature, ...(echo ? { echostr: ciphertext } : {}) },
    body: Buffer.from(echo ? '' : envelope(`<Encrypt><![CDATA[${ciphertext}]]></Encrypt>`)),
  };
}
