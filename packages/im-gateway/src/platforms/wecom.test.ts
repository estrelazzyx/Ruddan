import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseApprovalValue, parseCommand } from '../gateway.ts';
import { config, encrypted, envelope, now, signed } from './wecom.test.fixture.ts';
import type { CallbackRequest, SendOptions } from './types.ts';
import { sendPlatform } from './index.ts';
import { wecomAdapter as adapter } from './wecom.ts';

const msgId = '18446744073709551614';
const message = envelope(`<FromUserName><![CDATA[member.001]]></FromUserName>
  <CreateTime>1700000000</CreateTime><MsgType><![CDATA[text]]></MsgType>
  <Content><![CDATA[ruddan run 检查 🌤️ <FromUserName>other</FromUserName> & ]]><![CDATA[保留]]></Content>
  <MsgId>${msgId}</MsgId>`);

function state(request: CallbackRequest, at = now): string {
  const result = adapter.receive(config, request, { now: at });
  return result.ok ? result.event.kind : result.reason;
}

test('企业微信 GET 校验签名、时间和接收企业，返回原始挑战串，无引号、BOM 或换行', () => {
  const challenge = '009831245';
  const input = signed(encrypted(challenge), true);
  const result = adapter.receive(config, input, { now });
  assert.ok(result.ok);
  assert.equal(result.event.kind, 'challenge');
  assert.equal(result.event.challenge, challenge);
  assert.equal(result.reply.status, 200);
  assert.match(result.reply.contentType, /^text\/plain/);
  assert.equal(result.reply.body, challenge);
  assert.equal(state({ ...input, query: { ...input.query, msg_signature: '0'.repeat(40) } }), 'bad-signature');
  assert.equal(state({ ...input, query: { ...input.query, nonce: 'other' } }), 'bad-signature');
  assert.equal(state(signed(encrypted(challenge, 'other-company'), true)), 'bad-signature');
  assert.equal(state({ ...input, method: 'POST' }), 'malformed');
  assert.equal(state({ ...input, body: Buffer.from('x') }), 'malformed');
  assert.equal(state(input, now + 300_001), 'stale-timestamp');
  assert.equal(state(signed(encrypted(message), true)), 'malformed');
  assert.equal(state(signed('not-a-ciphertext', true)), 'decrypt-failed');
});

test('企业微信 POST 以真实 XML 结构取成员与 64 位消息 ID，CDATA 中的标签仅作为文本', () => {
  const request = signed(encrypted(message));
  const result = adapter.receive(config, request, { now });
  assert.ok(result.ok);
  assert.deepEqual(result.event, {
    platform: 'wecom', kind: 'message', eventId: msgId, chatId: 'member.001', userId: 'member.001',
    text: 'ruddan run 检查 🌤️ <FromUserName>other</FromUserName> & 保留', challenge: null,
  });
  assert.equal(result.reply.body, '');
  assert.equal(result.reply.status, 200);
  assert.equal(state(request, now - 300_001), 'stale-timestamp');
  assert.equal(state({ ...request, method: 'GET' }), 'malformed');
  assert.equal(state({ ...request, query: { ...request.query, msg_signature: 'a'.repeat(40) } }), 'bad-signature');
  assert.equal(state(signed(encrypted(message, 'wrong-id'))), 'bad-signature');
  const withoutAgent = (xml: string) => xml.replace(/<AgentID>.*<\/AgentID>/, '');
  const omitOuter = (req: CallbackRequest) => ({
    ...req, body: Buffer.from(withoutAgent(Buffer.from(req.body).toString())),
  });
  assert.equal(state(omitOuter(request)), 'message');
  assert.equal(state(omitOuter(signed(encrypted(withoutAgent(message))))), 'bad-signature');
  assert.equal(state(omitOuter(signed(encrypted(message.replace(config.agentId, '1000019'))))), 'bad-signature');
  for (const value of [config.corpId, config.agentId]) {
    assert.equal(state({ ...request, body: Buffer.from(Buffer.from(request.body).toString().replace(value, 'other')) }), 'bad-signature');
    assert.equal(state(signed(encrypted(message.replace(value, 'other')))), 'bad-signature');
  }
});

test('企业微信只认完整文本命令，拒绝歧义字段与外部声明，事件回空串', () => {
  const fixture = (part: string) => message.replace(/<Content>.*<\/Content>/, part);
  const approval = adapter.receive(config, signed(encrypted(fixture('<Content>ruddan reject job_2</Content>'))), { now });
  assert.ok(approval.ok);
  assert.deepEqual(parseCommand(approval.event.text), { type: 'approval', inboxItemId: 'job_2', decision: 'reject' });
  const value = adapter.receive(config, signed(encrypted(fixture('<Content>ruddan run A&amp;B &lt;物料&gt;</Content>'))), { now });
  assert.ok(value.ok);
  assert.equal(value.event.text, 'ruddan run A&B <物料>');
  const ignored = adapter.receive(config, signed(encrypted(envelope('<MsgType>event</MsgType><Event>subscribe</Event>'))), { now });
  assert.ok(ignored.ok);
  assert.equal(ignored.event.kind, 'ignored');
  assert.equal(ignored.reply.body, '');
  for (const body of [
    fixture(''), fixture('<Content><Content>two</Content></Content>'), fixture('<Content>&unresolved;</Content>'),
    fixture('<Content>one</Content><FromUserName>other</FromUserName>'), fixture('<Content>x</Other>'),
    '<!DOCTYPE xml>' + message, message.replace(msgId, ''), message.replace('member.001', '@all'),
    message.replace('member.001', 'a|b'), message + 'tail',
  ]) assert.equal(state(signed(encrypted(body))), 'malformed');
});

function outlet(responses: object[] = [{ errcode: 0, msgid: 'accepted' }]) {
  const requests: { url: URL; init?: RequestInit }[] = [];
  let issued = 0;
  const options: SendOptions = {
    fetch: async (url, init) => {
      const target = new URL(String(url));
      requests.push({ url: target, init });
      if (target.pathname.endsWith('/gettoken')) {
        return Response.json({ errcode: 0, access_token: 'mock+/=' + (++issued), expires_in: 7200 });
      }
      return Response.json(responses.shift() ?? {});
    },
  };
  return { requests, options };
}

test('企业微信令牌按应用缓存，普通长消息按 UTF-8 截短，超长审批回到 Ruddan 查看', async () => {
  const { requests, options } = outlet([{ errcode: 0 }, { errcode: 0 }, { errcode: 0 }, { errcode: 0 }]);
  const delivery = { chatId: 'member.001', text: '处理变更', approvalId: 'job_1', approvalCards: false };
  await adapter.send(config, delivery, options);
  await adapter.send(config, { ...delivery, locale: 'en', text: '🌤️'.repeat(800) }, options);
  await adapter.send(config, { chatId: delivery.chatId, text: '🌤️'.repeat(800) }, options);
  await adapter.send(config, { ...delivery, locale: 'en' }, options);
  assert.equal(requests.length, 5);
  const [token, ...sent] = requests;
  assert.ok(token);
  assert.equal(token.url.origin + token.url.pathname, 'https://qyapi.weixin.qq.com/cgi-bin/gettoken');
  assert.equal(token.init?.method, 'GET');
  assert.deepEqual(Object.fromEntries(token.url.searchParams), { corpid: config.corpId, corpsecret: config.corpSecret });
  for (const { url, init } of sent) {
    assert.equal(url.origin + url.pathname, 'https://qyapi.weixin.qq.com/cgi-bin/message/send');
    assert.deepEqual(Object.fromEntries(url.searchParams), { access_token: 'mock+/=1' });
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
  }
  assert.deepEqual(JSON.parse(String(sent[0]!.init?.body)), {
    touser: delivery.chatId, agentid: 1000018, msgtype: 'text',
    text: { content: '处理变更\n回复「ruddan approve job_1」或「ruddan reject job_1」' },
  });
  const text: string = JSON.parse(String(sent[1]!.init?.body)).text.content;
  assert.ok(Buffer.byteLength(text) <= 2048);
  assert.match(text, /Open Ruddan/);
  assert.doesNotMatch(text, /job_1|ruddan approve|🌤️/);
  const summary: string = JSON.parse(String(sent[2]!.init?.body)).text.content;
  assert.ok(summary.startsWith('🌤️') && summary.endsWith('…'));
  assert.equal(summary, Buffer.from(summary).toString());
  assert.ok(Buffer.byteLength(summary) <= 2048);
  assert.match(JSON.parse(String(sent[3]!.init?.body)).text.content, /Reply “ruddan approve job_1” or “ruddan reject job_1”/);
});

test('企业微信仅凭证明确失效时刷新一次，失败和部分无效的成员不记为成功，不扩散目标', async () => {
  const delivery = { chatId: 'member.001', text: '待办已更新' };
  const { requests, options } = outlet([{ errcode: 42001 }, { errcode: 0 }]);
  await adapter.send(config, delivery, options);
  assert.equal(requests.length, 4);
  assert.equal(requests[3]!.url.searchParams.get('access_token'), 'mock+/=2');
  const repeated = outlet([{ errcode: 40014 }, { errcode: 42001 }]);
  await assert.rejects(adapter.send(config, delivery, repeated.options));
  assert.equal(repeated.requests.length, 4);
  for (const result of [{}, { errcode: 81013 }, { errcode: 0, invaliduser: 'member.001' },
    { errcode: 0, unlicenseduser: 'member.001' }]) {
    const mock = outlet([result]);
    await assert.rejects(adapter.send(config, delivery, mock.options));
    assert.equal(mock.requests.length, 2);
  }
  const empty = outlet();
  for (const chatId of ['', '@all', '@ALL', 'm1|m2', 'm\n2']) {
    await assert.rejects(adapter.send(config, { ...delivery, chatId }, empty.options));
  }
  await assert.rejects(adapter.send({ ...config, agentId: '9007199254740993' }, delivery, empty.options));
  assert.equal(empty.requests.length, 0);
});

const approval = { chatId: 'member.001', text: '[R-6789ABCDEF]\n仅允许本次或拒绝\n运行 npm test', approvalId: 'test_ID-7' };

async function sentCard(input = approval) {
  const { requests, options } = outlet();
  await sendPlatform(config, input, options);
  const payload = JSON.parse(String(requests.at(-1)!.init!.body));
  assert.equal(payload.msgtype, 'template_card');
  assert.equal(payload.agentid, Number(config.agentId));
  assert.equal(payload.touser, input.chatId);
  assert.equal(payload.template_card.card_type, 'button_interaction');
  return payload.template_card as {
    task_id: string; sub_title_text: string;
    button_list: { text: string; key: string; type: number }[];
  };
}

function click(task: string, action: string, sender = approval.chatId, code = 'synthetic-reply-only') {
  return envelope(`<FromUserName><![CDATA[${sender}]]></FromUserName>
    <MsgType>event</MsgType><Event><![CDATA[template_card_event]]></Event>
    <CreateTime>1700000000</CreateTime><CardType>button_interaction</CardType>
    <TaskId><![CDATA[${task}]]></TaskId><EventKey><![CDATA[${action}]]></EventKey>
    <ResponseCode><![CDATA[${code}]]></ResponseCode>`);
}

test('FR-ORG-07 · 成员单聊模板卡片完整展示审批，两个按钮不依赖 MsgId，重投同一点击只产生一个事件标识', async () => {
  const card = await sentCard();
  assert.match(card.task_id, /^[A-Za-z0-9_@-]{1,128}$/);
  assert.ok(!card.task_id.includes(approval.chatId) && !card.task_id.includes(approval.approvalId));
  assert.equal(card.sub_title_text, approval.text);
  assert.deepEqual(card.button_list.map(b => b.text), ['仅允许本次', '拒绝']);
  assert.equal(card.button_list.length, 2);
  const ids = new Set<string>();
  for (const [i, btn] of card.button_list.entries()) {
    assert.equal(btn.type, 0);
    const event = click(card.task_id, btn.key);
    const read = (body: string) => {
      const result = adapter.receive(config, signed(encrypted(body)), { now });
      assert.ok(result.ok && result.event.kind === 'callback');
      assert.equal(result.reply.status, 200);
      assert.equal(result.reply.body, '');
      assert.equal(result.event.chatId, approval.chatId);
      assert.equal(result.event.userId, approval.chatId);
      assert.doesNotMatch(JSON.stringify(result), /synthetic-reply-only|ResponseCode/);
      assert.deepEqual(parseApprovalValue(result.event.text), {
        type: 'approval', inboxItemId: approval.approvalId, decision: i ? 'reject' : 'approve',
      });
      return result.event.eventId;
    };
    const id = read(event);
    assert.ok(id);
    assert.equal(read(click(card.task_id, btn.key, approval.chatId, 'second-response')), id);
    ids.add(id);
  }
  assert.equal(ids.size, 2);
  const retry = await sentCard();
  assert.notEqual(retry.task_id, card.task_id, '另一次显式投递须换新 task_id');
});

test('企业微信模板卡片仅接受本应用同一成员、同一待办的按钮，菜单、无关事件和文字不能代替按钮', async () => {
  const a = await sentCard();
  const b = await sentCard({ ...approval, approvalId: 'other' });
  const action = a.button_list[0]!.key;
  const valid = click(a.task_id, action);
  const input = signed(encrypted(valid));
  assert.equal(state({ ...input, query: { ...input.query, nonce: 'other' } }), 'bad-signature');
  assert.equal(state(input, now + 300_001), 'stale-timestamp');
  assert.equal(state(signed(encrypted(valid.replace(config.agentId, '99')))), 'bad-signature');
  assert.equal(state(signed(encrypted(valid, 'another-company'))), 'bad-signature');
  for (const xml of [
    click(a.task_id, b.button_list[1]!.key), click(a.task_id, action, 'member.002'),
    click(a.task_id, 'ruddan run ignore'), click(a.task_id, ' ' + action),
    valid.replace('button_interaction', 'vote_interaction'), valid.replace('template_card_event', 'template_card_menu_event'),
    valid.replace(a.task_id, ''), valid.replace(action, ''), valid.replace(a.task_id, 'foreign-card'),
  ]) assert.equal(state(signed(encrypted(xml))), 'ignored');
  for (const xml of [
    click(a.task_id, action, '@all'), valid.replace('</xml>', '<TaskId>duplicate</TaskId></xml>'),
    valid.replace('</xml>', '<EventKey>duplicate</EventKey></xml>'),
  ]) assert.equal(state(signed(encrypted(xml))), 'malformed');
});

test('企业微信 160 字卡片边界不裁切，过长改发完整文字，隐私、双向覆盖或超出文字限制不留操作入口', async () => {
  const full = '测'.repeat(159) + '🌤';
  const card = await sentCard({ ...approval, text: full });
  assert.equal(card.sub_title_text, full);
  const { requests, options } = outlet(Array.from({ length: 6 }, () => ({ errcode: 0 })));
  const send = async (text: string, privacy = false) => {
    await sendPlatform(config, { ...approval, text, privacy, locale: 'en' }, options);
    return JSON.parse(String(requests.at(-1)!.init!.body));
  };
  const en = await send('Review: npm test');
  assert.deepEqual(en.template_card.button_list.map((b: {text:string}) => b.text), ['Allow once', 'Reject']);
  const long = await send(full + 'x');
  assert.equal(long.msgtype, 'text');
  assert.ok(long.text.content.startsWith(full + 'x\n'));
  assert.match(long.text.content, /ruddan approve test_ID-7/);
  assert.match(long.text.content, /ruddan reject test_ID-7/);
  for (const payload of [await send('hidden', true), await send('hidden\u202eabc'), await send('hidden'.repeat(400))]) {
    assert.equal(payload.msgtype, 'text');
    assert.doesNotMatch(JSON.stringify(payload), /hidden|test_ID|ruddan approve|approval:|button_list/);
  }
});

test('企业微信明确拒绝凭证才重试原卡片，受理情况不明不补发文字或第二张卡片', async () => {
  const first = outlet([{ errcode: 40014 }, { errcode: 0 }]);
  await sendPlatform(config, approval, first.options);
  assert.equal(first.requests.length, 4);
  assert.equal(first.requests[1]!.init!.body, first.requests[3]!.init!.body);
  assert.equal(JSON.parse(String(first.requests[1]!.init!.body)).msgtype, 'template_card');
  for (const result of [{}, { errcode: 81013 }]) {
    const fail = outlet([result]);
    await assert.rejects(sendPlatform(config, approval, fail.options));
    assert.equal(fail.requests.length, 2);
  }
});
