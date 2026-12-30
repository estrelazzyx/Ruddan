/** 企业内部应用机器人，HTTP 接收模式。机器人消息和事件订阅使用不同协议。 */
import { latestStatus, messagePayload } from './payloads.ts';
import { PlatformDeliveryError } from './http.ts';
import { receiveCard, dingCard, postCard } from './dingtalk-card.ts';
import { timingSafeEqual } from 'node:crypto';
import { DINGTALK_TOLERANCE_MS, signDingTalk } from '../verify.ts';
import type { VerifyOptions } from '../verify.ts';
import { cachedToken, jsonReply, obj, parseObject, postJson, reject, requestJson, tokenKey } from './shared.ts';
import type {
  CallbackRequest, PlatformAdapter, PlatformConfig, PlatformDelivery, PlatformEvent, PlatformReceipt, SendOptions,
} from './types.ts';

const api = 'https://api.dingtalk.com/v1.0';

function header(request: CallbackRequest, name: string): string {
  const matches = Object.entries(request.headers).filter(([k]) => k.toLowerCase() === name);
  return matches.length === 1 ? matches[0]![1] : '';
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\p{Cc}]/u.test(value);
}

function ack(message?: Pick<PlatformEvent, 'chatId' | 'eventId' | 'text' | 'userId'>): PlatformReceipt {
  const event: PlatformEvent = {
    platform: 'dingtalk', kind: message ? 'message' : 'ignored', challenge: null,
    userId: null, chatId: '', text: '', eventId: '', ...message,
  };
  // 立即回空消息。后续通知按会话标识主动投递，绝不访问回调中的 sessionWebhook。
  return { ok: true, event, reply: jsonReply({ msgtype: 'empty' }) };
}

function receive(config: PlatformConfig, request: CallbackRequest, options: VerifyOptions = {}): PlatformReceipt {
  if (config.platform !== 'dingtalk' || !config.appSecret?.trim() || !id(config.robotCode)) {
    return reject('unconfigured');
  }
  if ((request.method ?? 'POST').toUpperCase() !== 'POST') return reject('malformed');
  if (Object.keys(request.headers).some(k=>k.toLowerCase().startsWith('x-ddpaas-signature'))) {
    return receiveCard(config, request, options);
  }

  // 官方 HTTP 机器人签名仅覆盖毫秒时间戳和应用密钥，字段来自请求头。
  const timestamp = header(request, 'timestamp');
  if (!/^\d+$/.test(timestamp) || !Number.isSafeInteger(Number(timestamp))) return reject('malformed');
  if (Math.abs((options.now ?? Date.now()) - Number(timestamp)) > (options.toleranceMs ?? DINGTALK_TOLERANCE_MS)) {
    return reject('stale-timestamp');
  }
  const expected = Buffer.from(signDingTalk(config.appSecret, timestamp));
  const actual = Buffer.from(header(request, 'sign'));
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) return reject('bad-signature');

  let body: Record<string, unknown>;
  try {
    body = parseObject(new TextDecoder('utf-8', { fatal: true }).decode(request.body));
  } catch {
    return reject('malformed');
  }
  if (body.robotCode !== undefined && body.robotCode !== config.robotCode) return reject('bad-signature');
  if (body.msgtype !== 'text' || body.errorCode) return ack();
  // senderId 是加密标识。成员白名单和私聊发送都只认已发布应用提供的 senderStaffId。
  const staffId = body.senderStaffId;
  if (!id(staffId) || (body.senderId && body.senderId === body.chatbotUserId)) return ack();
  if (body.senderCorpId && body.chatbotCorpId && body.senderCorpId !== body.chatbotCorpId) return ack();
  if (config.corpId && [body.senderCorpId,body.chatbotCorpId].some(corp=>corp && corp!==config.corpId)) return ack();
  const group = body.conversationType === '2';
  if (!group && body.conversationType !== '1') return ack();
  if (group && body.isInAtList === false) return ack();
  // 开放平台的 HTTP 接入示例还列出了顶层 content。若有 text，始终只读 text.content。
  const content = body.text === undefined ? body.content : obj(body.text).content;
  if (!id(body.msgId) || !id(body.conversationId) || typeof content !== 'string') return reject('malformed');
  if (!content.trim()) return ack();
  return ack({
    eventId: body.msgId, userId: staffId, text: content.trim(),
    chatId: group ? `group:${body.conversationId}` : `user:${staffId}`,
  });
}

async function send(config: PlatformConfig, message: PlatformDelivery, options: SendOptions): Promise<void> {
  const { appKey, appSecret, robotCode } = config;
  if (config.platform !== 'dingtalk' || !id(appKey) || !appSecret?.trim() || !id(robotCode)) {
    throw new Error('钉钉机器人凭据不完整');
  }
  const group = message.chatId.startsWith('group:');
  const target = message.chatId.slice(group ? 6 : 5);
  if ((!group && !message.chatId.startsWith('user:')) || !id(target)) {
    throw new Error('钉钉会话需要指定 user:成员ID 或 group:会话ID');
  }
  const render = (value: PlatformDelivery) => {
    const content = messagePayload('dingtalk', value);
    if (Buffer.byteLength(content.msgParam!) > 15_000) throw new Error('钉钉消息过长');
    return content;
  };
  const card = dingCard(config, message, group, target);
  const initial = card ? null : render(message);
  const token = await cachedToken(options, tokenKey('dingtalk', appKey, appSecret, robotCode), async () => {
    const result = await requestJson(options, `${api}/oauth2/accessToken`, postJson({ appKey, appSecret }));
    if (!result.accessToken || typeof result.accessToken !== 'string' || typeof result.expireIn !== 'number') {
      throw new Error('钉钉未返回应用访问凭证');
    }
    return { token: result.accessToken, expiresIn: result.expireIn };
  });
  if (card) return postCard(card, token, options);
  const content = message.readStatus ? render(latestStatus(message)) : initial;
  const route = group ? 'groupMessages/send' : 'oToMessages/batchSend';
  const destination = group ? { openConversationId: target } : { userIds: [target] };
  const result = await requestJson(options, `${api}/robot/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token },
    body: JSON.stringify({ ...destination, robotCode, ...content }),
  });
  if (result.code || result.errcode ||
      [result.invalidStaffIdList, result.flowControlledStaffIdList].some(
        (list) => list != null && (!Array.isArray(list) || list.length > 0),
      )) {
    throw new Error('钉钉消息未被接受，请检查接收对象、机器人权限和频率限制');
  }
  if (!id(result.processQueryKey)) throw new PlatformDeliveryError('uncertain');
}

export const dingtalkAdapter: PlatformAdapter = { receive, send };
