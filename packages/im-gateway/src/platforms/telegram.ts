import { messagePayload } from './payloads.ts';
import { PlatformDeliveryError } from './http.ts';
import { verifyTelegram } from '../verify.ts';
import { ignored, jsonReply, obj, parseObject, postJson, reject, requestJson, str, textReply } from './shared.ts';
import type { PlatformAdapter } from './types.ts';

function integer(value: unknown): string {
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

export const telegramAdapter: PlatformAdapter = {
  receive(config, request) {
    const checked = verifyTelegram(config.secret ?? '', request);
    if (!checked.ok) return reject(checked.reason);
    const data = parseObject(checked.payload);
    const eventId = integer(data.update_id);
    if (!eventId || eventId.startsWith('-')) return reject('malformed');
    const callback = obj(data.callback_query);
    const isButton = data.callback_query !== undefined;
    const message = obj(isButton ? callback.message : data.message);
    const sender = obj(isButton ? callback.from : message.from);
    const chat = obj(message.chat);
    const chatId = integer(chat.id);
    const userId = integer(sender.id);
    const callbackId = str(callback.id);
    const messageId = !isButton && integer(message.message_id);
    if (isButton && !callbackId) return reject('malformed');
    // A method returned in the webhook response stops the spinner without an extra API call.
    const reply = isButton ? jsonReply({ method: 'answerCallbackQuery', callback_query_id: callbackId }) : textReply('');
    let text = str(isButton ? callback.data : message.text);
    if (sender.is_bot === true || chat.type === 'channel' || message.direct_messages_topic || !text.trim()) return ignored('telegram', reply);
    if (message.is_topic_message !== undefined && typeof message.is_topic_message !== 'boolean') return reject('malformed');
    if (isButton) {
      if (callback.inline_message_id || !chatId) return ignored('telegram', reply);
      const author = obj(message.from);
      if (author.id !== undefined && integer(author.id) !== config.botToken?.split(':')[0]) return ignored('telegram', reply);
    } else if (message.sender_chat || message.forward_origin || message.via_bot || message.is_automatic_forward) {
      return ignored('telegram');
    } else {
      const addressed = /^\s*\/(ruddan|marina)@([A-Za-z0-9_]+)(?=\s|$)/i.exec(text);
      if (addressed) {
        const expected = config.botUsername?.replace(/^@/, '').toLowerCase();
        if (!expected || addressed[2]!.toLowerCase() !== expected) return ignored('telegram');
        text = '/' + addressed[1]! + text.slice(addressed[0].length);
      }
    }
    if (!userId || !chatId || !/^[1-9]\d*$/.test(userId) || chatId === '0') return reject('malformed');
    return {
      ok: true, reply,
      event: {
        platform: 'telegram', eventId, userId, chatId, text, challenge: null,
        ...(message.is_topic_message ? { topicId: integer(message.message_thread_id) } : {}),
        ...(messageId && /^[1-9]\d*$/.test(messageId) ? { messageId } : {}),
        kind: isButton ? 'callback' : 'message', ...(isButton ? { callbackId } : {}),
      },
    };
  },

  async send(config, message, options) {
    if (!/^-?[1-9]\d{0,18}$/.test(message.chatId)) throw new Error('Invalid Telegram chat');
    const result = await requestJson(options, `https://api.telegram.org/bot${config.botToken}/sendMessage`, postJson({
      chat_id: message.chatId, ...messagePayload('telegram', message),
      ...(message.topicId ? { message_thread_id: Number(message.topicId) } : {}),
    }));
    if (result.ok !== true) throw new PlatformDeliveryError(result.ok === false ? 'failed' : 'uncertain');
  },
};
