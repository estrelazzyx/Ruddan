import { messagePayload } from './payloads.ts';
import { deliveryNonce, PlatformDeliveryError } from './http.ts';
import { verifyDiscord } from '../verify.ts';
import { challenge, ignored, jsonReply, obj, parseObject, postJson, reject, requestJson, str } from './shared.ts';
import type { PlatformAdapter } from './types.ts';

function discordId(value: unknown): string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : '';
}

// Support a slash command followed by a subcommand, with one string option.
function command(data: Record<string, unknown>): string {
  const name = str(data.name);
  if (!['ruddan', 'marina'].includes(name)) return '';
  if (!Array.isArray(data.options) || !data.options.length) return name;
  if (data.options.length !== 1) return '';
  const option = obj(data.options[0]);
  if (option.name === 'help') {
    if (option.type !== 1 || option.value !== undefined || (option.options !== undefined &&
        (!Array.isArray(option.options) || option.options.length))) return '';
    return `${name} help`;
  }
  if (option.name === 'status') {
    // 不把 status 的子参数当成另一条指令。即使参数形如 run … 也只能查询。
    if (typeof option.value === 'string') return `${name} status ${option.value}`;
    if (option.options === undefined || Array.isArray(option.options) && !option.options.length) return `${name} status`;
    if (!Array.isArray(option.options) || option.options.length !== 1) return '';
    const ref = obj(option.options[0]).value;
    return typeof ref === 'string' ? `${name} status ${ref}` : '';
  }
  if (option.name === 'cancel') {
    const key=typeof option.value === 'string' ? option.value :
      Array.isArray(option.options) && option.options.length===1 ? obj(option.options[0]).value : null;
    return typeof key === 'string' && /^Q-[a-f0-9]{16}$/i.test(key) ? `${name} cancel ${key}` : '';
  }
  if (typeof option.value === 'string') return `${name} ${option.value}`;
  if (!['approve', 'reject', 'run'].includes(str(option.name))) return '';
  if (!Array.isArray(option.options) || option.options.length !== 1) return '';
  const value = obj(option.options[0]).value;
  return typeof value === 'string' ? `${name} ${option.name} ${value}` : '';
}

export const discordAdapter: PlatformAdapter = {
  receive(config, request, options) {
    const checked = verifyDiscord(config.publicKey ?? '', request, options);
    if (!checked.ok) return reject(checked.reason === 'malformed' ? 'bad-signature' : checked.reason);
    const payload = parseObject(checked.payload);
    if (payload.application_id !== undefined && payload.application_id !== config.appId) return reject('bad-signature');
    if (payload.type === 1) return challenge('discord', { type: 1 });
    if (payload.application_id !== config.appId) return reject('bad-signature');
    const data = obj(payload.data);
    const button = payload.type === 3;
    const reply = button ? jsonReply({ type: 6 }) : jsonReply({
      type: 4, data: { content: 'Ruddan received this request.', flags: 64, allowed_mentions: { parse: [] } },
    });
    const user = obj(obj(payload.member).user ?? payload.user);
    if (user.bot === true || user.system === true) return ignored('discord', reply);
    if (payload.type === 4) return ignored('discord', jsonReply({ type: 8, data: { choices: [] } }));
    if (!button && payload.type !== 2) return ignored('discord', reply);
    if (button && data.component_type !== 2) return ignored('discord', reply);
    if (!button && data.type !== undefined && data.type !== 1) return ignored('discord', reply);
    const text = button ? str(data.custom_id) : command(data);
    if (!text) return ignored('discord', reply);
    return { ok: true, reply, event: {
      platform: 'discord', kind: button ? 'callback' : 'message', text, challenge: null,
      userId: discordId(user.id), chatId: discordId(payload.channel_id), eventId: discordId(payload.id),
    } };
  },

  async send(config, message, options) {
    if (!discordId(message.chatId)) throw new Error('Invalid Discord channel');
    const nonce = deliveryNonce(options,message);
    const request = postJson({ ...messagePayload('discord',message), ...(nonce ? {nonce,enforce_nonce:true} : {}) });
    request.headers = { 'Content-Type': 'application/json', Authorization: `Bot ${config.botToken}` };
    const result = await requestJson(options, `https://discord.com/api/v10/channels/${message.chatId}/messages`, request);
    if (result.code !== undefined) throw new Error('Discord delivery failed');
    if (!discordId(result.id)) throw new PlatformDeliveryError('uncertain');
  },
};
