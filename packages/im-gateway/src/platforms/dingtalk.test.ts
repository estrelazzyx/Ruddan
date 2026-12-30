import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { parseCommand } from '../gateway.ts';
import { dingtalkAdapter as adapter } from './dingtalk.ts';
import type { CallbackRequest, PlatformConfig, PlatformReceipt, SendOptions } from './types.ts';

const config = {
  platform: 'dingtalk', appKey: 'example-app', appSecret: 'test-only-secret', robotCode: 'example-robot',
} satisfies PlatformConfig;
const now = 1_700_000_000_000;
const payload = {
  msgtype: 'text', msgId: 'msg+a/01==', robotCode: config.robotCode,
  chatbotCorpId: 'company-a', senderCorpId: 'company-a', senderStaffId: '0012',
  chatbotUserId: 'bot', senderId: 'opaque', conversationType: '2',
  conversationId: 'cid+x/y==', isInAtList: true, text: { content: '  ruddan run 检查日报\n 保留明细  ' },
  sessionWebhook: 'https://example.invalid/do-not-follow',
};

function callback(overrides: Record<string, unknown> = {}): CallbackRequest {
  const sign = createHmac('sha256', config.appSecret).update(String(now)).update('\n').update(config.appSecret).digest('base64');
  return {
    method: 'POST', headers: { Timestamp: String(now), SiGn: sign },
    body: Buffer.from(JSON.stringify({ ...payload, ...overrides })),
  };
}

function state(receipt: PlatformReceipt): string {
  return receipt.ok ? receipt.event.kind : receipt.reason;
}

test('钉钉 HTTP 机器人仅接收签名请求头，拒绝查询串、重名头、错误签名、超时和错误方法', () => {
  const input = callback();
  const read = (request: CallbackRequest) => state(adapter.receive(config, request, { now }));
  assert.equal(read({ ...input, headers: {}, query: { timestamp: String(now), sign: input.headers.SiGn! } }), 'malformed');
  assert.equal(read({ ...input, headers: { ...input.headers, sign: input.headers.SiGn! } }), 'bad-signature');
  assert.equal(read({ ...input, headers: { ...input.headers, SiGn: 'incorrect' }, body: Buffer.from('invalid') }), 'bad-signature');
  assert.equal(read({ ...input, method: 'GET' }), 'malformed');
  assert.equal(read({ ...input, body: Buffer.from('[]') }), 'malformed');
  assert.equal(read({ ...input, body: Buffer.from([0xff]) }), 'malformed');
  assert.equal(state(adapter.receive({ ...config, appSecret: '' }, input, { now })), 'unconfigured');
  for (const offset of [-3_600_001, 3_600_001]) {
    assert.equal(state(adapter.receive(config, input, { now: now + offset })), 'stale-timestamp');
  }
  assert.equal(state(adapter.receive(config, input, { now: now + 3_600_000 })), 'message');
});

test('钉钉把群聊的加密会话 ID 原样保留，单聊和白名单使用成员 ID，原生回执不含消息内容', () => {
  const group = adapter.receive(config, callback(), { now });
  assert.ok(group.ok);
  assert.deepEqual(group.event, {
    platform: 'dingtalk', kind: 'message', eventId: payload.msgId, chatId: 'group:cid+x/y==', userId: '0012',
    text: 'ruddan run 检查日报\n 保留明细', challenge: null,
  });
  assert.deepEqual(parseCommand(group.event.text), { type: 'run', prompt: '检查日报\n 保留明细' });
  assert.equal(group.reply.status, 200);
  assert.match(group.reply.contentType, /^application\/json/);
  assert.deepEqual(JSON.parse(group.reply.body), { msgtype: 'empty' });
  const one = adapter.receive(config, callback({
    conversationType: '1', isInAtList: false, text: { content: ' ruddan approve pending_1' },
  }), { now });
  assert.ok(one.ok);
  assert.equal(one.event.chatId, 'user:0012');
  assert.deepEqual(parseCommand(one.event.text), { type: 'approval', decision: 'approve', inboxItemId: 'pending_1' });
  const flat = adapter.receive(config, callback({ text: undefined, content: 'ruddan reject pending_1' }), { now });
  assert.ok(flat.ok);
  assert.equal(flat.event.text, 'ruddan reject pending_1');
});

test('钉钉忽略外部和机器人消息，不使用昵称、管理员标记或其他身份兜底', () => {
  const read = (overrides: Record<string, unknown>) => state(adapter.receive(config, callback(overrides), { now }));
  for (const override of [
    { msgtype: 'richText' }, { senderStaffId: undefined, senderNick: '0012', isAdmin: true },
    { senderStaffId: '' }, { senderCorpId: 'company-b' }, { senderId: 'bot' },
    { conversationType: '3' }, { isInAtList: false }, { text: { content: ' ' } }, { errorCode: 20001 },
  ]) assert.equal(read(override), 'ignored');
  assert.equal(read({ robotCode: 'other-robot' }), 'bad-signature');
  assert.equal(read({ msgId: undefined }), 'malformed');
  assert.equal(read({ conversationId: '' }), 'malformed');
  assert.equal(read({ text: {}, content: 'ruddan run skip' }), 'malformed');
});

function outlet(reply: object = { processQueryKey: 'accepted' }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const options: SendOptions = {
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'mock-token', expireIn: 7200 });
      return Response.json(reply);
    },
  };
  return { options, calls };
}

test('钉钉群聊、单聊主动发送只走官方 API，按应用合并令牌请求，审批命令可直接回贴', async () => {
  const { options, calls } = outlet();
  const first = adapter.receive(config, callback(), { now });
  assert.ok(first.ok);
  await Promise.all([
    adapter.send(config, { chatId: first.event.chatId, text: '确认变更', approvalId: 'job_1' }, options),
    adapter.send(config, { chatId: 'user:0012', text: '线程就绪' }, options),
  ]);
  const api = 'https://api.dingtalk.com/v1.0';
  assert.equal(calls.length, 3);
  const [auth] = calls;
  assert.ok(auth);
  assert.equal(auth.url, api + '/oauth2/accessToken');
  assert.deepEqual(JSON.parse(String(auth.init?.body)), { appKey: config.appKey, appSecret: config.appSecret });
  for (const { init } of calls) {
    assert.ok(init);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
  }
  const body = (route: string) => {
    const send = calls.find(call => call.url === api + '/robot/' + route);
    assert.ok(send);
    assert.equal(new Headers(send.init?.headers).get('x-acs-dingtalk-access-token'), 'mock-token');
    return JSON.parse(String(send.init?.body));
  };
  assert.deepEqual(body('groupMessages/send'), {
    openConversationId: payload.conversationId, robotCode: config.robotCode, msgKey: 'sampleText',
    msgParam: JSON.stringify({ content: '确认变更\n回复「ruddan approve job_1」或「ruddan reject job_1」' }),
  });
  assert.deepEqual(body('oToMessages/batchSend'), {
    userIds: ['0012'], robotCode: config.robotCode, msgKey: 'sampleText', msgParam: JSON.stringify({ content: '线程就绪' }),
  });
  await adapter.send({ ...config, appSecret: 'rotated-test-value' }, { chatId: 'user:0012', text: '新消息' }, options);
  assert.equal(calls.filter(call => call.url.endsWith('/oauth2/accessToken')).length, 2);
});

test('钉钉在请求前拦截无目标和超长模板，HTTP 成功仍须检查缺失、限流和无效成员的回执', async () => {
  const { calls, options } = outlet();
  for (const chatId of ['', 'group:', 'user:', 'cid123', 'https://example.invalid/']) {
    await assert.rejects(adapter.send(config, { chatId, text: 'x' }, options));
  }
  await assert.rejects(adapter.send(config, { chatId: 'group:cid123', text: '中'.repeat(5000) }, options));
  assert.equal(calls.length, 0);
  for (const result of [
    {}, { code: 'denied' }, { processQueryKey: 'ok', invalidStaffIdList: ['0012'] },
    { processQueryKey: 'ok', flowControlledStaffIdList: ['0012'] },
  ]) {
    const mock = outlet(result);
    await assert.rejects(adapter.send(config, { chatId: 'user:0012', text: 'x' }, mock.options));
    assert.equal(mock.calls.length, 2);
  }
});
