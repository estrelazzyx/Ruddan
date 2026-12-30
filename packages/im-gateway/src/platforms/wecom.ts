/** 企业微信自建应用。只使用本企业应用的成员单聊，不使用群机器人 Webhook。 */
import { parseApprovalValue } from '../gateway.ts';
import { approvalValue, latestStatus, messagePayload } from './payloads.ts';
import { PlatformDeliveryError } from './http.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DEFAULT_TOLERANCE_MS, decryptWecom } from '../verify.ts';
import type { VerifyOptions } from '../verify.ts';
import {
  cachedToken, invalidateToken, reject, requestJson, textReply, tokenKey,
} from './shared.ts';
import type {
  CallbackRequest, PlatformAdapter, PlatformConfig, PlatformDelivery, PlatformEvent, PlatformReceipt, SendOptions,
} from './types.ts';

const api = 'https://qyapi.weixin.qq.com/cgi-bin';
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * 只读取回调的 <xml> 直系标量字段。顺序扫描，CDATA 中出现的标签不参与身份解析。
 * 不接受 DTD、外部实体、重复字段或在标量中嵌套其他节点。
 */
function fields(source: string): Record<string, string> | null {
  const document = /^\s*(?:<\?xml\s+version=["']1\.0["'](?:\s+encoding=["']UTF-8["'])?\s*\?>\s*)?<xml>([\s\S]*)<\/xml>\s*$/i.exec(source);
  const body = document?.[1];
  if (!body || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(body)) return null;
  const result: Record<string, string> = Object.create(null);
  const token = /<([A-Za-z][A-Za-z0-9_]{0,63})>|<\/([A-Za-z][A-Za-z0-9_]{0,63})>|<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/y;
  let name: string | undefined;
  while (token.lastIndex < body.length) {
    const match = token.exec(body);
    if (!match) return null;
    const [, open, close, cdata, text] = match;
    if (open) {
      if (name || Object.hasOwn(result, open)) return null;
      name = open;
      result[name] = '';
    } else if (close) {
      if (name !== close) return null;
      name = undefined;
    } else if (!name) {
      if (cdata !== undefined || text?.trim()) return null;
    } else if (cdata !== undefined) {
      result[name] += cdata;
    } else if (text) {
      if (text.includes(']]>') || /&(?!(?:amp|lt|gt|quot|apos);)/.test(text)) return null;
      result[name] += text.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => entities[entity]!);
    }
  }
  return name ? null : result;
}

function validAgent(value: string | undefined): value is string {
  return !!value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

function member(value: string | undefined): value is string {
  // 目标限一个成员，避免 touser 特殊值造成全员或多收件人投递。
  return !!value && value.length <= 256 && !/[|\s\p{Cc}]/u.test(value) && !/^@all$/i.test(value);
}

function accepted(event: Partial<PlatformEvent> = {}): PlatformReceipt {
  return {
    ok: true,
    event: {
      platform: 'wecom', kind: 'ignored', chatId: '', userId: null, text: '', eventId: '', challenge: null,
      ...event,
    },
    reply: textReply(typeof event.challenge === 'string' ? event.challenge : ''),
  };
}

// 每次显式发送使用新任务号。摘要仅将事件配对到收件成员与待办，不能代替验签或服务端授权。
function cardId(nonce: string, recipient: string, approval: string) {
  const digest = createHash('sha256').update(JSON.stringify([nonce, recipient, approval])).digest('base64url');
  return `rd1_${nonce}_${digest}`;
}

function button(inner: Record<string, string>): PlatformReceipt {
  if (inner.Event !== 'template_card_event' || inner.CardType !== 'button_interaction') return accepted();
  const { FromUserName: sender, TaskId: task, EventKey: action } = inner;
  if (!member(sender)) return reject('malformed');
  const nonce = /^rd1_([0-9a-f]{32})_/.exec(task ?? '')?.[1];
  const cmd = parseApprovalValue(action ?? '');
  if (!nonce || !cmd || action !== approvalValue(cmd.inboxItemId, cmd.decision) ||
      task !== cardId(nonce, sender, cmd.inboxItemId)) return accepted();
  // 点击没有文字消息的 MsgId。重投可以换时间、密文或 ResponseCode，不能成为新决定。
  return accepted({
    kind: 'callback', chatId: sender, userId: sender, text: action,
    eventId: `card:${task}:${cmd.decision}`,
  });
}

function receive(config: PlatformConfig, request: CallbackRequest, options: VerifyOptions = {}): PlatformReceipt {
  const { token, encodingAesKey, corpId, agentId } = config;
  if (config.platform !== 'wecom' || !token?.trim() || !corpId?.trim() || !validAgent(agentId) ||
      !encodingAesKey || !/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)) {
    return reject('unconfigured');
  }
  const { timestamp = '', nonce = '', msg_signature: signature = '', echostr } = request.query ?? {};
  const method = (request.method ?? (echostr === undefined ? 'POST' : 'GET')).toUpperCase();
  const echo = method === 'GET';
  if ((echo && (!echostr || request.body.length)) || (!echo && (method !== 'POST' || echostr !== undefined)) ||
      !/^\d+$/.test(timestamp) || !nonce || !Number.isSafeInteger(Number(timestamp) * 1000)) {
    return reject('malformed');
  }
  if (Math.abs((options.now ?? Date.now()) - Number(timestamp) * 1000) > (options.toleranceMs ?? DEFAULT_TOLERANCE_MS)) {
    return reject('stale-timestamp');
  }

  let encrypted = echostr;
  if (!echo) {
    let outer;
    try {
      outer = fields(new TextDecoder('utf-8', { fatal: true }).decode(request.body));
    } catch {
      return reject('malformed');
    }
    if (!outer?.Encrypt) return reject('malformed');
    // 外层 AgentID 只在应用相关回调中提供。下面始终核验密文内的应用、企业和接收方。
    if (outer.ToUserName !== corpId || (outer.AgentID !== undefined && outer.AgentID !== agentId)) {
      return reject('bad-signature');
    }
    encrypted = outer.Encrypt;
  }
  if (!encrypted || !/^[0-9a-f]{40}$/.test(signature)) return reject('bad-signature');
  // security-allow(weak-hash): 企业微信回调协议固定使用 SHA-1 校验 msg_signature，仅用于平台互操作。
  const expected = createHash('sha1').update([token, timestamp, nonce, encrypted].sort().join('')).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return reject('bad-signature');

  let clear;
  try {
    clear = decryptWecom(encodingAesKey, encrypted);
  } catch {
    return reject('decrypt-failed');
  }
  if (clear.appId !== corpId) return reject('bad-signature');
  if (echo) {
    // 地址校验仅回显挑战串，不能把普通 POST 消息当作挑战串回显。
    if (!clear.message || /[<\r\n]/.test(clear.message)) return reject('malformed');
    return accepted({ kind: 'challenge', challenge: clear.message });
  }
  const inner = fields(clear.message);
  if (!inner?.MsgType) return reject('malformed');
  if (inner.ToUserName !== corpId || inner.AgentID !== agentId) return reject('bad-signature');
  if (inner.MsgType === 'event') return button(inner);
  if (inner.MsgType !== 'text') return accepted();
  const { FromUserName: sender, MsgId: eventId, Content: text } = inner;
  if (!member(sender) || !eventId || !/^\d{1,20}$/.test(eventId) || text === undefined) return reject('malformed');
  if (!text.trim()) return accepted();
  // MsgId 为 64 位整数，全程按字符串去重。
  return accepted({ kind: 'message', eventId, chatId: sender, userId: sender, text: text.trim() });
}

async function send(config: PlatformConfig, message: PlatformDelivery, options: SendOptions): Promise<void> {
  const { corpId, corpSecret, agentId } = config;
  if (config.platform !== 'wecom' || !corpId?.trim() || !corpSecret?.trim() || !validAgent(agentId)) {
    throw new Error('企业微信应用凭据不完整');
  }
  if (!member(message.chatId)) throw new Error('企业微信收件人必须是单个成员');
  const key = tokenKey('wecom', corpId, agentId, corpSecret);
  const task = message.approvalId ? cardId(randomBytes(16).toString('hex'), message.chatId, message.approvalId) : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await cachedToken(options, key, async () => {
      const query = new URLSearchParams({ corpid: corpId, corpsecret: corpSecret });
      const result = await requestJson(options, `${api}/gettoken?${query}`, { method: 'GET' });
      if (result.errcode !== 0 || !result.access_token || typeof result.access_token !== 'string' ||
          typeof result.expires_in !== 'number') throw new Error('企业微信未返回应用访问凭证');
      return { token: result.access_token, expiresIn: result.expires_in };
    });
    const payload = messagePayload('wecom', latestStatus(message));
    if (payload.template_card && task) payload.template_card.task_id = task;
    const body = JSON.stringify({ touser: message.chatId, agentid: Number(agentId), ...payload });
    const query = new URLSearchParams({ access_token: token });
    const result = await requestJson(options, `${api}/message/send?${query}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    // 仅在平台明确拒绝凭证时重取，网络中断或结果不明时不能重发。
    if (result.errcode === 40014 || result.errcode === 42001) {
      invalidateToken(options, key, token);
      continue;
    }
    if (typeof result.errcode !== 'number') throw new PlatformDeliveryError('uncertain');
    if (result.errcode !== 0 || result.invaliduser || result.unlicenseduser) {
      throw new Error('企业微信消息未被接受，请检查应用可见范围和成员权限');
    }
    return;
  }
  throw new Error('企业微信应用访问凭证已失效');
}

export const wecomAdapter: PlatformAdapter = { receive, send };
