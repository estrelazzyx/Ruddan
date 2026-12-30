import { messagePayload } from './payloads.ts';
import { PlatformDeliveryError } from './http.ts';
import { verifySlack } from '../verify.ts';
import { challenge, ignored, obj, parseObject, postJson, reject, requestJson, str, textReply } from './shared.ts';
import type { PlatformAdapter } from './types.ts';

function bodyOf(input: string): Record<string, unknown> {
  if (input.trimStart().startsWith('{')) return parseObject(input);
  // Interactivity and slash commands are signed over the original form-encoded bytes.
  const form = new URLSearchParams(input);
  const seen = new Set<string>();
  for (const key of form.keys()) {
    if (seen.has(key)) throw new Error('Ambiguous Slack form');
    seen.add(key);
  }
  if (form.has('payload')) return parseObject(form.get('payload')!);
  if (form.has('command')) return Object.fromEntries(form);
  throw new Error('Unsupported Slack request');
}

function thread(message: Record<string, unknown>) {
  if (message.thread_ts === undefined) return {};
  const parent = str(message.thread_ts);
  return parent && parent === message.ts ? {} : { topicId: parent };
}

export const slackAdapter: PlatformAdapter = {
  receive(config, request, options) {
    const checked = verifySlack(config.secret ?? '', request, options);
    if (!checked.ok) return reject(checked.reason);
    const data = bodyOf(checked.payload);
    const platform = 'slack';
    if (data.type === 'url_verification') {
      return str(data.challenge) ? challenge(platform, { challenge: data.challenge }) : reject('malformed');
    }

    const reply = textReply('');
    if (data.type === 'event_callback') {
      const event = obj(data.event);
      if ((event.type !== 'message' && event.type !== 'app_mention') ||
          event.bot_id || event.bot_profile || event.subtype || !str(event.text).trim()) return ignored(platform);
      const text = str(event.text).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
      const messageId = str(event.ts);
      return { ok: true, reply, event: {
        platform, eventId: str(data.event_id), kind: 'message', text, challenge: null,
        ...(messageId ? { messageId } : {}),
        chatId: str(event.channel), userId: str(event.user),
        ...thread(event),
      } };
    }
    if (data.type === 'block_actions' || data.type === 'interactive_message') {
      if (!Array.isArray(data.actions) || data.actions.length !== 1) return ignored(platform);
      const action = obj(data.actions[0]);
      if (action.type !== 'button') return ignored(platform);
      const channel = str(obj(data.channel).id);
      const container = str(obj(data.container).channel_id);
      if (channel && container && channel !== container) return reject('malformed');
      const chatId = channel || container;
      const userId = str(obj(data.user).id);
      const ts = str(action.action_ts) || str(data.action_ts);
      const eventId = ts ? `action:${chatId}:${userId}:${ts}` : str(data.trigger_id);
      return { ok: true, reply, event: {
        platform, eventId, kind: 'callback', text: str(action.value), challenge: null, chatId, userId,
        ...thread(obj(data.message)),
      } };
    }
    if (data.command === '/ruddan' || data.command === '/marina') {
      return { ok: true, reply, event: {
        platform, eventId: str(data.trigger_id), kind: 'message', text: `${data.command} ${str(data.text)}`.trim(),
        chatId: str(data.channel_id), userId: str(data.user_id), challenge: null,
      } };
    }
    return ignored(platform);
  },

  async send(config, message, options) {
    const result = await requestJson(options, 'https://slack.com/api/chat.postMessage', postJson({
      channel: message.chatId, ...messagePayload('slack', message),
      ...(message.topicId ? { thread_ts: message.topicId, reply_broadcast: false } : {}),
    }, config.botToken));
    if (result.ok !== true) throw new PlatformDeliveryError(result.ok === false ? 'failed' : 'uncertain');
  },
};
