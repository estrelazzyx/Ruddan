import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { parseCommand, receivePlatform, sendPlatform } from '../index.ts';
import type { CallbackRequest, PlatformConfig, PlatformReceipt, SendOptions } from '../index.ts';

const plain = { platform: 'feishu', appId: 'cli_test', appSecret: 'app-secret', token: 'verify-test' } as const;
const config: PlatformConfig = { ...plain, secret: randomBytes(11).toString('hex') };
const now = 1_770_000_000_000;
const header = { app_id: plain.appId, token: plain.token, event_type: 'im.message.receive_v1', event_id: 'e01' };
const data = {
  schema: '2.0', header,
  event: {
    sender: { sender_id: { open_id: 'ou_me' }, sender_type: 'user' },
    message: { chat_id: 'oc_demo', message_type: 'text', message_id: 'om_text', content: '{"text":"@_user_1 ruddan run 发布"}' },
  },
};
const challenge = { type: 'url_verification', token: plain.token, challenge: 'fixed-value' };
const raw = (value: unknown): CallbackRequest => ({ headers: {}, body: Buffer.from(JSON.stringify(value)) });

function encrypted(value: unknown, ivByte = 37): CallbackRequest {
  const iv = Buffer.alloc(16, ivByte);
  const key = createHash('sha256').update(config.secret!).digest();
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64');
  const { body } = raw({ encrypt });
  const ts = String(now / 1000);
  const nonce = 'random-nonce';
  const digest = createHash('sha256').update(ts + nonce + config.secret).update(body).digest('hex');
  return { body, headers: { 'X-Lark-Request-Timestamp': ts, 'X-Lark-Request-Nonce': nonce, 'X-Lark-Signature': digest } };
}

function accepted(result: PlatformReceipt) {
  assert.equal(result.ok, true);
  assert.equal(result.reply.status, 200);
  return result.event;
}

test('飞书明文、加密与首次加密 URL 验证均核对 Verification Token，只返回 challenge', () => {
  for (const result of [
    receivePlatform(plain, raw(challenge)), receivePlatform(config, encrypted(challenge), { now }),
    receivePlatform(config, { ...encrypted(challenge), headers: {} }),
  ]) {
    assert.equal(accepted(result).kind, 'challenge');
    assert.deepEqual(JSON.parse(result.reply.body), { challenge: challenge.challenge });
  }
  const mismatch = encrypted({ ...challenge, token: 'other' });
  assert.equal(receivePlatform(config, { ...mismatch, headers: {} }).ok, false);
  assert.equal(receivePlatform(config, mismatch, { now }).ok, false);
  assert.equal(receivePlatform(config, raw(challenge)).ok, false);
  assert.equal(receivePlatform(config, { ...encrypted(data), headers: {} }).ok, false);
});

test('飞书 V2 明文与不同 IV 的加密事件使用同一事件 ID，校验目标应用和发件人', () => {
  const event = accepted(receivePlatform(plain, raw(data)));
  assert.equal(event.userId, 'ou_me');
  assert.equal(event.chatId, 'oc_demo');
  assert.equal(event.eventId, 'e01');
  assert.deepEqual(parseCommand(event.text), { type: 'run', prompt: '发布' });
  for (const iv of [4, 92]) assert.deepEqual(accepted(receivePlatform(config, encrypted(data, iv), { now })), event);
  for (const change of [{ app_id: 'cli_other' }, { token: 'other' }, { event_id: '' }]) {
    const changed = { ...data, header: { ...header, ...change } };
    assert.equal(receivePlatform(config, encrypted(changed), { now }).ok, false);
    assert.equal(receivePlatform(plain, raw(changed)).ok, false);
  }
  const bot = { ...data.event.sender, sender_type: 'app' };
  const ignored = receivePlatform(plain, raw({ ...data, event: { ...data.event, sender: bot } }));
  assert.equal(accepted(ignored).kind, 'ignored');
  const signed = encrypted(data);
  assert.equal(receivePlatform(config, { ...signed, body: encrypted(data, 3).body }, { now }).reply.status, 401);
  assert.equal(receivePlatform(config, signed, { now: now + 301_000 }).reply.status, 401);
});

test('飞书卡片从 operator 和 context 读身份，审批值回传到同一群，卡片更新 token 不进入事件', async () => {
  let sent: Record<string, string> | undefined;
  const options: SendOptions = { fetch: async (url, init) => {
    if (String(url).endsWith('tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'tenant', expire: 7200 });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer tenant');
    sent = JSON.parse(String(init?.body)) as Record<string, string>;
    return Response.json({ code: 0 });
  } };
  await sendPlatform(config, { chatId: 'oc_demo', text: 'review <at id=all>!', approvalId: 'a-1' }, options);
  assert.ok(sent);
  assert.equal(sent.receive_id, 'oc_demo');
  assert.equal(sent.msg_type, 'interactive');
  assert.ok(!sent.content!.includes('<at '));
  const button = JSON.parse(sent.content!).elements[1].actions[1];
  const click = {
    schema: '2.0', header: { ...header, event_type: 'card.action.trigger', event_id: 'cb-1' },
    event: { operator: { open_id: 'ou_me' }, context: { open_chat_id: 'oc_demo' }, token: 'card-update-only', action: button },
  };
  const result = receivePlatform(config, encrypted(click), { now });
  assert.deepEqual(accepted(result), {
    platform: 'feishu', eventId: 'cb-1', userId: 'ou_me', chatId: 'oc_demo', kind: 'callback',
    text: 'approval:a-1:reject', challenge: null,
  });
  assert.equal(result.reply.body, '{}');
  assert.ok(!JSON.stringify(result).includes('card-update-only'));
});

test('飞书 access token 按凭据和客户端缓存，明确失效只补取一次，网络失败不重发', async () => {
  const endpoints: string[] = [];
  let authCount = 0;
  let expire = false;
  let networkFailure = false;
  const client: SendOptions = { fetch: async (url, init) => {
    const endpoint = new URL(String(url));
    assert.equal(endpoint.hostname, 'open.feishu.cn');
    endpoints.push(endpoint.pathname);
    if (endpoint.pathname.endsWith('/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'token-' + ++authCount, expire: 7200 });
    }
    if (networkFailure) throw new Error('internal private request');
    const sent = JSON.parse(String(init?.body));
    assert.equal(endpoint.searchParams.get('receive_id_type'), 'chat_id');
    assert.equal(sent.msg_type, 'text');
    assert.equal(JSON.parse(sent.content).text, 'test');
    if (expire) {
      expire = false;
      return Response.json({ code: 99991663 });
    }
    return Response.json({ code: 0 });
  } };
  const send = (bot: PlatformConfig = config) => sendPlatform(bot, { chatId: 'oc_1', text: 'test' }, client);
  await Promise.all([send(), send()]);
  assert.equal(authCount, 1);
  await send({ ...config, appSecret: 'rotated' });
  assert.equal(authCount, 2);
  expire = true;
  await send();
  assert.equal(authCount, 3);
  networkFailure = true;
  const count = endpoints.length;
  await assert.rejects(send(), /^Error: IM delivery failed$/);
  assert.equal(endpoints.length, count + 1);
});
