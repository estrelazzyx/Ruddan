import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { parseApprovalValue, parseCommand, receivePlatform, signSlack } from '../index.ts';
import type { CallbackRequest, PlatformConfig, PlatformReceipt } from '../index.ts';

const now = 1_770_000_000_000;
const timestamp = String(now / 1000);
const telegram = { platform: 'telegram', secret: 'secret_1', botToken: '911:synthetic' } as const;
const slack = { platform: 'slack', secret: 'local-slack', botToken: 'fake-token' } as const;
const pair = generateKeyPairSync('ed25519');
const discord = {
  platform: 'discord', appId: '121212', botToken: 'fake-token',
  publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
} as const;
const tg = (data: unknown): CallbackRequest => ({
  headers: { 'X-Telegram-Bot-Api-Secret-Token': telegram.secret }, body: Buffer.from(JSON.stringify(data)),
});

function signed(config: PlatformConfig, input: unknown, at = timestamp): CallbackRequest {
  const body = Buffer.from(input instanceof URLSearchParams ? input.toString() : JSON.stringify(input));
  if (config.platform === 'slack') return { body, headers: {
    'X-Slack-Request-Timestamp': at, 'X-Slack-Signature': signSlack(config.secret!, at, body),
  } };
  const signature = sign(null, Buffer.concat([Buffer.from(at), body]), pair.privateKey).toString('hex');
  return { body, headers: { 'x-Signature-Timestamp': at, 'X-Signature-Ed25519': signature } };
}

function accept(result: PlatformReceipt) {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reply.status, 200);
  return result.event;
}

const message = { chat: { id: -1003456, type: 'supergroup' }, from: { id: 1234, is_bot: false }, text: '/ruddan run 排查超时' };

test('Telegram 消息按 update_id 去重，保留发件人与群号，不转交匿名、转发或修改的消息', () => {
  const request = tg({ update_id: 98, message });
  const result = receivePlatform(telegram, request);
  const event = accept(result);
  assert.deepEqual(event, {
    platform: 'telegram', kind: 'message', eventId: '98', chatId: '-1003456', userId: '1234', text: message.text, challenge: null,
  });
  assert.deepEqual(parseCommand(event.text), { type: 'run', prompt: '排查超时' });
  assert.deepEqual(receivePlatform(telegram, request), result);
  for (const change of [
    { sender_chat: { id: 2 } }, { from: { id: 2, is_bot: true } }, { forward_origin: {} }, { via_bot: { id: 1 } },
  ]) {
    assert.equal(accept(receivePlatform(telegram, tg({ update_id: 99, message: { ...message, ...change } }))).kind, 'ignored');
  }
  assert.equal(accept(receivePlatform(telegram, tg({ update_id: 99, edited_message: message }))).kind, 'ignored');
  assert.equal(receivePlatform(telegram, tg({ message })).ok, false);
  assert.equal(receivePlatform(telegram, tg({ update_id: Number.MAX_SAFE_INTEGER + 1, message })).ok, false);
});

test('Telegram 群命令只接收发给当前机器人的名字，兼容原有两种命令名称', () => {
  const bot = { ...telegram, botUsername: '@Ruddan_Test_Bot' };
  for (const prefix of ['ruddan', 'marina', '/ruddan', '/marina', '/Ruddan@ruddan_test_bot', '/marina@Ruddan_Test_Bot']) {
    const req = tg({ update_id: 42, message: { ...message, text: '  ' + prefix + ' run hello' } });
    assert.deepEqual(parseCommand(accept(receivePlatform(bot, req)).text), { type: 'run', prompt: 'hello' });
    if (prefix.includes('@')) assert.equal(accept(receivePlatform(telegram, req)).kind, 'ignored');
  }
  const other = tg({ update_id: 43, message: { ...message, text: '/ruddan@another_bot approve task1' } });
  assert.equal(accept(receivePlatform(bot, other)).kind, 'ignored');
});

test('Telegram 的 callback_query 使用点击者身份并在 webhook 内结束按钮进度，拒绝非审批载荷', () => {
  const callback = {
    from: { id: 4321 }, id: 'callback-id', data: 'approval:A_8:approve',
    message: { chat: message.chat, from: { id: 911, is_bot: true } },
  };
  const received = (change: object) => receivePlatform(telegram, tg({ update_id: 100, callback_query: { ...callback, ...change } }));
  const receipt = received({});
  const event = accept(receipt);
  assert.equal(event.userId, '4321');
  assert.equal(event.callbackId, 'callback-id');
  assert.equal(event.chatId, '-1003456');
  assert.deepEqual(parseApprovalValue(event.text), { type: 'approval', inboxItemId: 'A_8', decision: 'approve' });
  assert.deepEqual(JSON.parse(receipt.reply.body), { method: 'answerCallbackQuery', callback_query_id: 'callback-id' });
  for (const change of [{ data: 'ruddan run no' }, { message }, { inline_message_id: 'not-a-chat' }]) {
    const other = received(change);
    assert.equal(accept(other).kind, 'ignored');
    assert.equal(other.reply.body, receipt.reply.body);
  }
});

test('Slack URL 校验、提及事件与斜杠命令保留平台身份，忽略机器人和编辑', () => {
  const receipt = receivePlatform(slack, signed(slack, { type: 'url_verification', challenge: 'c' }), { now });
  assert.equal(accept(receipt).kind, 'challenge');
  assert.deepEqual(JSON.parse(receipt.reply.body), { challenge: 'c' });
  const incoming = { type: 'app_mention', user: 'U1', channel: 'C1', text: '<@U0> ruddan run A &amp; B' };
  const slackMessage = (change: object) => receivePlatform(slack, signed(slack, {
    type: 'event_callback', event_id: 'Ev01', event: { ...incoming, ...change },
  }), { now });
  const event = accept(slackMessage({}));
  assert.equal(event.eventId, 'Ev01');
  assert.deepEqual(parseCommand(event.text), { type: 'run', prompt: 'A & B' });
  for (const change of [{ bot_id: 'B' }, { subtype: 'message_changed' }, { bot_profile: {} }]) {
    assert.equal(accept(slackMessage(change)).kind, 'ignored');
  }
  const form = new URLSearchParams({ command: '/ruddan', user_id: 'U1', channel_id: 'C1', text: 'run a + b', trigger_id: 't1' });
  const command = accept(receivePlatform(slack, signed(slack, form), { now }));
  assert.equal(command.eventId, 't1');
  assert.deepEqual(parseCommand(command.text), { type: 'run', prompt: 'a + b' });
  form.append('user_id', 'U2');
  assert.equal(receivePlatform(slack, signed(slack, form), { now }).ok, false);
});

test('Slack 签名覆盖原始表单编码，按钮仅在来源一致时生效，同一动作的事件键稳定', () => {
  const button = {
    type: 'block_actions', user: { id: 'U1' }, container: { channel_id: 'C1' },
    actions: [{ action_ts: '46.62', type: 'button', value: 'approval:B:reject' }],
  };
  const request = signed(slack, new URLSearchParams({ payload: JSON.stringify(button) }));
  const result = receivePlatform(slack, request, { now });
  assert.equal(accept(result).eventId, 'action:C1:U1:46.62');
  assert.equal(accept(result).text, 'approval:B:reject');
  assert.equal(result.reply.body, '');
  const modified = { ...request, body: Buffer.from(Buffer.from(request.body).toString().replace('%3A', '%3a')) };
  assert.equal(receivePlatform(slack, modified, { now }).reply.status, 401);
  assert.equal(receivePlatform(slack, signed(slack, { ...button, channel: { id: 'C2' } }), { now }).ok, false);
  assert.deepEqual(receivePlatform(slack, request, { now }), result);
});

test('Discord 签名 PING、服务器子命令与私聊按钮使用不同原生回执', () => {
  const receive = (data: object) => receivePlatform(discord, signed(discord, {
    id: '300', channel_id: '400', application_id: discord.appId, ...data,
  }), { now });
  const ping = receive({ type: 1 });
  assert.equal(accept(ping).kind, 'challenge');
  assert.deepEqual(JSON.parse(ping.reply.body), { type: 1 });
  const slash = receive({
    type: 2, member: { user: { id: '123' } },
    data: { name: 'ruddan', type: 1, options: [{ name: 'run', type: 1, options: [{ name: 'prompt', value: 'test' }] }] },
  });
  assert.deepEqual(parseCommand(accept(slash).text), { type: 'run', prompt: 'test' });
  assert.equal(accept(slash).userId, '123');
  assert.equal(JSON.parse(slash.reply.body).data.flags, 64);
  const help = (extra:object={})=>accept(receive({
    type: 2, member: {user:{id:'123'}},
    data: { name: 'ruddan', type: 1, options: [{name:'help',type:1,...extra}] },
  }));
  assert.deepEqual(parseCommand(help().text),{type:'help'});
  assert.equal(help({options:[]}).text,'ruddan help');
  assert.equal(help({options:[{name:'task',value:'run a'}]}).kind,'ignored');
  assert.equal(help({value:'run a'}).kind,'ignored');
  const cancel = (value:string)=>accept(receive({
    type: 2, member: {user:{id:'123'}},
    data: { name: 'ruddan', type: 1, options: [{name:'cancel',type:1,options:[{name:'ref',value}]}] },
  }));
  assert.equal(cancel('Q-ABCD0123456789EF').text,'ruddan cancel Q-ABCD0123456789EF');
  assert.equal(cancel('run never').kind,'ignored');
  const click = receive({ type: 3, user: { id: '901' }, data: { component_type: 2, custom_id: 'approval:X:reject' } });
  assert.deepEqual(accept(click), {
    kind: 'callback', userId: '901', platform: 'discord', eventId: '300', chatId: '400',
    text: 'approval:X:reject', challenge: null,
  });
  assert.deepEqual(JSON.parse(click.reply.body), { type: 6 });
  assert.equal(receive({ type: 1, application_id: '999' }).reply.status, 401);
  assert.equal(accept(receive({ type: 4 })).kind, 'ignored');
  assert.equal(accept(receive({ type: 3, data: { component_type: 3 } })).kind, 'ignored');
});

test('Discord、Slack 认证不接受过期时间、重复签名字段、改写后的字节或缺少身份', () => {
  for (const config of [discord, slack]) {
    const payload = config === discord ? { type: 1 } : { type: 'url_verification', challenge: 'hello' };
    const req = signed(config, payload);
    for (const age of [-300001, 300001]) assert.equal(receivePlatform(config, req, { now: now + age }).reply.status, 401);
    assert.equal(receivePlatform(config, { ...req, body: Buffer.from('{}') }, { now }).reply.status, 401);
    const duplicate = Object.keys(req.headers)[0]!.toLowerCase();
    assert.equal(receivePlatform(config, { ...req, headers: { ...req.headers, [duplicate]: 'bad' } }, { now }).ok, false);
  }
  assert.equal(receivePlatform(discord, { body: Buffer.from('{}'), headers: {} }).reply.status, 401);
  const noActor = { type: 'event_callback', event_id: 'ev', event: { type: 'message', channel: 'c', text: 'hi' } };
  assert.equal(receivePlatform(slack, signed(slack, noActor), { now }).ok, false);
});

test('Telegram 仅取实际话题编号，普通引用不改收件位置，不明话题不得落回群聊', () => {
  const receive = (fields: Record<string,unknown>) =>
    receivePlatform(telegram,tg({update_id:203,message:{...message,...fields}}));
  assert.equal(accept(receive({ message_thread_id: 21 })).topicId,undefined);
  assert.equal(accept(receive({ is_topic_message:true, message_thread_id:21 })).topicId,'21');
  assert.equal(accept(receive({ is_topic_message:true, message_thread_id:71,chat:{id:1234,type:'private'} })).topicId,'71');
  for (const invalid of [undefined, -1, 0, 4.5, '12', 2**53]) {
    assert.equal(receive({is_topic_message:true,message_thread_id:invalid}).ok,false);
  }
  assert.equal(accept(receive({direct_messages_topic:{topic_id:63}})).kind,'ignored');
});

test('Slack 保持完整父消息时间戳，频道原消息、讨论串回复和无效位置互不混用', () => {
  const receive = (thread_ts:unknown) => receivePlatform(slack,signed(slack,{
    type:'event_callback', event_id:'Ev4',event:{
      type:'app_mention',channel:'C1',user:'U1',text:'<@bot> ruddan status',ts:'1900000000.000031',thread_ts,
    },
  }),{now});
  assert.equal(accept(receive('1900000000.000031')).topicId,undefined);
  assert.equal(accept(receive('1900000000.000030')).topicId,'1900000000.000030');
  for (const invalid of [null, 1, '', '1', 'a.b', '1.2\n3']) assert.equal(receive(invalid).ok,false);
});
