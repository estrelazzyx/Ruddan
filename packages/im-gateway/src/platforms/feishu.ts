import { latestStatus, messagePayload } from './payloads.ts';
import { deliveryNonce, PlatformDeliveryError } from './http.ts';
import { timingSafeEqual } from 'node:crypto';
import { decryptFeishu, verifyFeishu } from '../verify.ts';
import {
  cachedToken, challenge, ignored, invalidateToken, jsonReply, obj,
  parseObject, postJson, reject, requestJson, str, tokenKey,
} from './shared.ts';
import type { PlatformAdapter } from './types.ts';

const api = 'https://open.feishu.cn/open-apis';

function matches(token: unknown, expected: string | undefined): boolean {
  if (typeof token !== 'string' || !expected) return false;
  const bytes = Buffer.from(expected);
  return bytes.length === Buffer.byteLength(token) && timingSafeEqual(Buffer.from(token), bytes);
}

export const feishuAdapter: PlatformAdapter = {
  receive(config, request, options) {
    const platform = 'feishu';
    // URL checks can precede normal signed delivery. Only a verified encrypted challenge
    // can use this branch. A missing signature can never turn into an event or card action.
    if (config.secret && !Object.keys(request.headers).some(k => /^x-lark-(?:signature|request-(?:nonce|timestamp))$/i.test(k))) {
      try {
        const envelope = parseObject(new TextDecoder().decode(request.body));
        const data = parseObject(decryptFeishu(config.secret, str(envelope.encrypt)));
        if (data.type === 'url_verification' && matches(data.token, config.token) && str(data.challenge)) {
          return challenge(platform, { challenge: data.challenge });
        }
      } catch {
        // Return one indistinguishable error for all unauthenticated bodies.
      }
      return reject('bad-signature');
    }
    const checked = verifyFeishu(config, request, options);
    if (!checked.ok) return reject(checked.reason);
    const data = parseObject(checked.payload);
    if (data.type === 'url_verification') {
      if (!matches(data.token, config.token)) return reject('bad-signature');
      return str(data.challenge) ? challenge(platform, { challenge: data.challenge }) : reject('malformed');
    }
    const header = obj(data.header);
    if (header.app_id !== config.appId || !matches(header.token, config.token)) return reject('bad-signature');
    const event = obj(data.event);
    const eventId = str(header.event_id);
    const reply = jsonReply({});
    if (header.event_type === 'card.action.trigger') {
      const action = obj(event.action);
      if (action.tag !== undefined && action.tag !== 'button') return ignored(platform, reply);
      const values = obj(action.value);
      const text = str(values.ruddan ?? values.marina);
      if (!text) return ignored(platform, reply);
      return { ok: true, reply, event: {
        platform, eventId, kind: 'callback', text, challenge: null,
        userId: str(obj(event.operator).open_id), chatId: str(obj(event.context).open_chat_id),
      } };
    }
    if (header.event_type !== 'im.message.receive_v1') return ignored(platform, reply);
    const sender = obj(event.sender);
    const message = obj(event.message);
    if (sender.sender_type !== 'user' || message.message_type !== 'text') return ignored(platform, reply);
    const text = str(parseObject(str(message.content)).text).trim().replace(/^@_user_\d+\s*/, '');
    if (!text) return ignored(platform, reply);
    const messageId = str(message.message_id);
    return { ok: true, reply, event: {
      platform, eventId, kind: 'message', text, challenge: null,
      ...(messageId ? { messageId } : {}),
      userId: str(obj(sender.sender_id).open_id), chatId: str(message.chat_id),
    } };
  },

  async send(config, message, options) {
    const key = tokenKey('feishu', config.appId!, config.appSecret!);
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await cachedToken(options, key, async () => {
        const auth = await requestJson(options, `${api}/auth/v3/tenant_access_token/internal`, postJson({
          app_id: config.appId, app_secret: config.appSecret,
        }));
        if (auth.code !== 0 || typeof auth.expire !== 'number') throw new Error('Feishu authorization failed');
        return { token: str(auth.tenant_access_token), expiresIn: auth.expire };
      });
      const current = latestStatus(message);
      const payload = { receive_id: current.chatId, uuid: deliveryNonce(options,current), ...messagePayload('feishu', current) };
      const result = await requestJson(options, `${api}/im/v1/messages?receive_id_type=chat_id`, postJson(payload, token));
      if (result.code === 0) return;
      if (typeof result.code !== 'number') throw new PlatformDeliveryError('uncertain');
      if (result.code !== 99991663 && result.code !== 99991665) break;
      invalidateToken(options, key, token);
    }
    throw new Error('Feishu delivery failed');
  },
};
