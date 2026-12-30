/** Synthetic callbacks only. These credentials and platform replies never leave the test process. */
import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { ImPlatform } from '@marina/contracts';

export type Hook = { method?: 'GET'; query?: URLSearchParams; headers?: Record<string, string>; body?: string };
export const json = (input: unknown): Hook => ({ body: JSON.stringify(input) });
const key = randomBytes(32);
const discordKeys = generateKeyPairSync('ed25519');
export const sample: Record<ImPlatform, { chat: string; credentials: Record<string, string> }> = {
  feishu: { chat: 'oc_10', credentials: { appId: 'cli_test', appSecret: 'example', token: 'verify', secret: 'encrypt' } },
  telegram: { chat: '-10001', credentials: { secret: 'bot-test', botToken: '321:synthetic', botUsername: 'rd_test_bot' } },
  dingtalk: { chat: 'group:cID+/=', credentials: { appKey: 'app', appSecret: 'local-app', robotCode: 'robot' } },
  wecom: { chat: '33', credentials: { agentId: '10', corpId: 'corp', token: 'sample', corpSecret: 'local',
    encodingAesKey: key.toString('base64').slice(0, 43) } },
  slack: { chat: 'C01', credentials: { secret: 'slack-test', botToken: 'bot' } },
  discord: { chat: '10001', credentials: { appId: '111', botToken: 'bot',
    publicKey: discordKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex') } },
};

export function wecom(clear: string, echo = false): Hook {
  const bytes = Buffer.from(clear);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  const raw = Buffer.concat([randomBytes(16), size, bytes, Buffer.from('corp')]);
  const count = 32 - raw.length % 32;
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(raw), cipher.update(Buffer.alloc(count, count)), cipher.final()]).toString('base64');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'test';
  // security-allow(weak-hash): 仅在合成企业微信回调中按平台格式生成校验字段。
  const signature = createHash('sha1').update(['sample', timestamp, nonce, encrypted].sort().join('')).digest('hex');
  const query = new URLSearchParams({ timestamp, nonce, msg_signature: signature });
  if (echo) {
    query.set('echostr', encrypted);
    return { method: 'GET', query };
  }
  return {
    query, headers: { 'content-type': 'text/xml' },
    body: `<xml><ToUserName>corp</ToUserName><AgentID>10</AgentID><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
  };
}

export function feishu(value: object): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update('encrypt').digest(), iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64');
  const body = JSON.stringify({ encrypt });
  const headers = { 'X-Lark-Request-Timestamp': ts, 'X-Lark-Request-Nonce': 'nonce',
    'X-Lark-Signature': createHash('sha256').update(ts + 'nonce' + 'encrypt').update(body).digest('hex') };
  return { body, headers };
}

export function slack(value: object | URLSearchParams): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const form = value instanceof URLSearchParams;
  const body = form ? value.toString() : JSON.stringify(value);
  return { body, headers: {
    'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
    'X-Slack-Request-Timestamp': ts,
    'X-Slack-Signature': 'v0=' + createHmac('sha256', 'slack-test').update('v0:' + ts + ':' + body).digest('hex'),
  } };
}

export function discord(value: object): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ application_id: '111', ...value });
  return { body, headers: {
    'X-Signature-Timestamp': ts, 'X-Signature-Ed25519': sign(null, Buffer.from(ts + body), discordKeys.privateKey).toString('hex'),
  } };
}

export function hook(platform: ImPlatform, event: string, actor: string, choice?: string, status?: string, help = false): Hook {
  const { chat } = sample[platform];
  const command = help ? 'ruddan help' : status === undefined ? choice ?? 'ruddan run ask-permission' : ('ruddan status ' + status).trim();
  switch (platform) {
    case 'feishu':
      return feishu({
        schema: '2.0', header: { app_id: 'cli_test', token: 'verify', event_id: event,
          event_type: choice ? 'card.action.trigger' : 'im.message.receive_v1' },
        event: choice ? { operator: { open_id: actor }, context: { open_chat_id: chat },
          action: { tag: 'button', value: { ruddan: choice } } } : {
          sender: { sender_id: { open_id: actor }, sender_type: 'user' },
          message: { chat_id: chat, message_id: 'om_' + event, message_type: 'text', content: JSON.stringify({ text: '@_user_1 ' + command }) },
        },
      });
    case 'telegram': {
      const from = { id: Number(actor), is_bot: false };
      const target = { id: Number(chat), type: 'supergroup' };
      const input = choice ? { callback_query: { id: 'cq' + event, from, data: choice, message: { chat: target, from: { id: 321 } } } }
        : { message: { text: command.replace('ruddan','/ruddan@rd_test_bot'), from, chat: target } };
      return { ...json({ update_id: Number(event), ...input }), headers: { 'X-Telegram-Bot-Api-Secret-Token': 'bot-test' } };
    }
    case 'wecom':
      return wecom(`<xml><ToUserName>corp</ToUserName><FromUserName>${actor}</FromUserName><AgentID>10</AgentID>` +
        `<MsgId>${event}</MsgId><MsgType>text</MsgType><Content><![CDATA[${command}]]></Content></xml>`);
    case 'dingtalk': {
      const timestamp = String(Date.now());
      return { ...json({ msgtype: 'text', senderStaffId: actor, robotCode: 'robot', conversationId: chat.slice(6),
        conversationType: '2', msgId: event, text: { content: command } }),
      headers: { timestamp, sign: createHmac('sha256', 'local-app').update(timestamp + '\nlocal-app').digest('base64') } };
    }
    case 'slack':
      return choice ? slack(new URLSearchParams({ payload: JSON.stringify({
        type: 'block_actions', user: { id: actor }, channel: { id: chat },
        actions: [{ type: 'button', action_ts: event + '.01', value: choice }],
      }) })) : slack({ type: 'event_callback', event_id: event,
        event: { type: 'app_mention', channel: chat, user: actor, text: '<@BOT> ' + command } });
    case 'discord':
      return discord({ id: event, type: choice ? 3 : 2, channel_id: chat, member: { user: { id: actor } },
        data: choice ? { component_type: 2, custom_id: choice } :
          { type: 1, name: 'ruddan', options: [help ? { name: 'help', type: 1 } : status === undefined
            ? { name: 'run', type: 1, options: [{ name: 'task', value: 'ask-permission' }] }
            : { name: 'status', type: 1, options: status ? [{ name: 'ref', value: status }] : [] }] },
      });
  }
}

export function simulatedDelivery(lifetime = 7200) {
  const notifications: { host: string; body: string }[] = [];
  const imFetch: typeof fetch = async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    assert.equal(init?.redirect, 'error');
    if (hostname === 'open.feishu.cn' && pathname.endsWith('/tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'fake', expire: lifetime });
    }
    if (hostname === 'api.dingtalk.com' && pathname.endsWith('/oauth2/accessToken')) {
      return Response.json({ accessToken: 'fake', expireIn: lifetime });
    }
    if (hostname === 'qyapi.weixin.qq.com' && pathname.endsWith('/gettoken')) {
      return Response.json({ errcode: 0, access_token: 'fake', expires_in: lifetime });
    }
    notifications.push({ host: hostname, body: String(init?.body) });
    if (hostname==='api.dingtalk.com' && pathname.endsWith('/createAndDeliver')) {
      const {outTrackId}=JSON.parse(String(init?.body));
      return Response.json({success:true,result:{outTrackId,deliverResults:[{success:true}]}});
    }
    switch (hostname) {
      case 'open.feishu.cn': return Response.json({ code: 0, data: { message_id: 'om_123' } });
      case 'api.telegram.org': return Response.json({ ok: true, result: { message_id: 123 } });
      case 'api.dingtalk.com': return Response.json({ processQueryKey: 'test-id' });
      case 'qyapi.weixin.qq.com': return Response.json({ errcode: 0, msgid: 'test-id' });
      case 'slack.com': return Response.json({ ok: true, ts: '23.56' });
      case 'discord.com': return Response.json({ id: '321' });
      default: throw new Error('Unknown IM platform');
    }
  };
  return { notifications, imFetch };
}
