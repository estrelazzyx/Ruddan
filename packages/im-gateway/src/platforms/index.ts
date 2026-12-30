import { isUtf8 } from 'node:buffer';
import { GENERIC_NOTICE } from '../model.ts';
import { parseApprovalValue } from '../gateway.ts';
import type { Platform, VerifyOptions } from '../verify.ts';
import { validatePlatformConfig } from './config.ts';
import { dingtalkAdapter } from './dingtalk.ts';
import { discordAdapter } from './discord.ts';
import { feishuAdapter } from './feishu.ts';
import { PlatformDeliveryError } from './http.ts';
import { slackAdapter } from './slack.ts';
import { telegramAdapter } from './telegram.ts';
import { wecomAdapter } from './wecom.ts';
import { ignored, reject } from './shared.ts';
import type { CallbackRequest, PlatformAdapter, PlatformConfig, PlatformDelivery, PlatformReceipt, SendOptions } from './types.ts';

const adapters: Record<Platform, PlatformAdapter> = {
  dingtalk: dingtalkAdapter, discord: discordAdapter, feishu: feishuAdapter,
  slack: slackAdapter, telegram: telegramAdapter, wecom: wecomAdapter,
};

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\s\p{Cc}]/u.test(value);
}

function validTopic(platform: Platform, topic: unknown): boolean {
  if (topic === undefined) return true;
  if (typeof topic !== 'string') return false;
  if (platform === 'telegram') return /^[1-9]\d{0,15}$/.test(topic) && Number.isSafeInteger(Number(topic));
  return platform === 'slack' && /^[1-9]\d{0,15}\.\d{1,9}$/.test(topic);
}

function validRequest(request: CallbackRequest, platform: Platform, options: VerifyOptions): boolean {
  if (!(request.body instanceof Uint8Array) || request.body.byteLength > 1024 * 1024) return false;
  const method = request.method?.toUpperCase() ?? 'POST';
  if (method !== 'POST' && !(platform === 'wecom' && method === 'GET')) return false;
  if (options.now !== undefined && !Number.isFinite(options.now)) return false;
  if (options.toleranceMs !== undefined && !(Number.isFinite(options.toleranceMs) && options.toleranceMs >= 0)) return false;
  // The HTTP layer passes unique headers and query parameters. Do not choose between conflicting signatures.
  const keys = new Set<string>();
  for (const [name, value] of Object.entries(request.headers)) {
    if (keys.has(name.toLowerCase()) || typeof value !== 'string' || /[\r\n]/.test(value)) return false;
    keys.add(name.toLowerCase());
  }
  return isUtf8(request.body);
}

/** Authenticates the platform and normalizes the event. The service still authorizes actor + chat + task. */
export function receivePlatform(config: PlatformConfig, request: CallbackRequest, options: VerifyOptions = {}): PlatformReceipt {
  if (!Object.hasOwn(adapters, config.platform) || validatePlatformConfig(config).length) return reject('unconfigured');
  try {
    if (!validRequest(request, config.platform, options)) return reject('malformed');
    const result = adapters[config.platform].receive(config, request, options);
    if (!result.ok) return result;
    const { event, reply } = result;
    if (event.kind === 'message' || event.kind === 'callback') {
      if (!id(event.eventId) || !id(event.userId) || !id(event.chatId) || !event.text.trim()) return reject('malformed');
      if (event.messageId !== undefined && !id(event.messageId)) return reject('malformed');
      if (!validTopic(config.platform, event.topicId)) return reject('malformed');
      if (event.kind === 'callback' && !parseApprovalValue(event.text)) return ignored(config.platform, reply);
    }
    return result;
  } catch {
    return reject('malformed');
  }
}

/** Secret values, request bodies and endpoint errors must never reach notification logs. */
export async function sendPlatform(config: PlatformConfig, message: PlatformDelivery, options: SendOptions): Promise<void> {
  if (!Object.hasOwn(adapters, config.platform) || validatePlatformConfig(config).length) throw new Error('Invalid IM configuration');
  if (typeof options?.fetch !== 'function' || !id(message.chatId) ||
      !validTopic(config.platform, message.topicId)) throw new Error('Invalid IM delivery');
  const delivery: PlatformDelivery = message.privacy ? {
    chatId: message.chatId,
    topicId: message.topicId,
    text: GENERIC_NOTICE[message.approvalId ? 'approval' : message.kind ?? 'ready'][message.locale ?? 'zh'],
  } : { ...message };
  if (typeof delivery.text !== 'string' || !delivery.text.trim() || delivery.text.length > 64 * 1024 ||
      (delivery.approvalId !== undefined && !/^[A-Za-z0-9_-]{1,40}$/.test(delivery.approvalId))) {
    throw new Error('Invalid IM message');
  }
  try {
    options.signal?.throwIfAborted();
    await adapters[config.platform].send(config, delivery, options);
  } catch (error) {
    throw new PlatformDeliveryError(error instanceof PlatformDeliveryError && error.outcome === 'uncertain' ? 'uncertain' : 'failed');
  }
}
