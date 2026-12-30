/** FR-ORG-07/08 · 只向临时主机发 HTTP 请求。模拟企业微信和智能体，回调使用实际送出的卡片字段。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { ImRule } from '@marina/contracts';
import { config, encrypted, envelope, signed } from '../../../packages/im-gateway/src/platforms/wecom.test.fixture.ts';
import { CARD_TTL } from '../src/im/retention.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

interface Card {
  task_id: string;
  sub_title_text: string;
  button_list: { key: string }[];
}
interface Delivery {
  touser: string;
  msgtype: 'template_card' | 'text';
  text?: { content: string };
  template_card?: Card;
}

const member = 'tester.1';
const peer = 'tester.2';
const senderOnly = 'tester.3';

async function fixture(t: TestContext, overrides: Partial<ImRule> = {}) {
  const sent: Delivery[] = [];
  const { platform, ...credentials } = config;
  const f = await jobHost(t, { imFetch: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin, 'https://qyapi.weixin.qq.com');
    assert.equal(init?.redirect, 'error');
    if (target.pathname === '/cgi-bin/gettoken') {
      return Response.json({ errcode: 0, access_token: 'synthetic-token', expires_in: 7200 });
    }
    assert.equal(target.pathname, '/cgi-bin/message/send');
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ errcode: 0, msgid: String(sent.length), response_code: 'synthetic-update-handle' });
  } });
  const listen = async () => {
    const { url } = await f.app.listen(0);
    assert.equal(new URL(url).hostname, '127.0.0.1');
    return url;
  };
  let base = await listen();
  const rule: ImRule = {
    platform, name: '企业微信本地联测', environmentId: f.app.getStatus().environmentId,
    projectId: f.repo, driverId: 'claude', senderIds: [member, peer, senderOnly],
    approverIds: [member, peer], chatIds: [member, peer, senderOnly],
    privacy: false, enabled: true, locale: 'zh', ...overrides,
  };
  const { binding } = await f.call('im.save', { binding: rule, commandId: randomUUID(), credentials });
  assert.equal(binding.cardReady, true);
  const list = () => f.app.ctx.bots.repo.list(base);
  const settled = () => waitFor(() => !list().recent.some(r => r.state === 'queued' || r.state === 'working'), '企业微信队列清空');
  const post = async (actor: string, part: string) => {
    const xml = envelope(`<FromUserName><![CDATA[${actor}]]></FromUserName>` +
      `<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>${part}`);
    const { body, query } = signed(encrypted(xml), false, Date.now());
    const reply = await fetch(base + binding.callbackPath + '?' + new URLSearchParams(query), {
      method: 'POST', headers: { 'content-type': 'application/xml' }, redirect: 'error', body: Buffer.from(body),
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    assert.equal(await reply.text(), '');
  };
  let sequence = 0;
  const text = (line: string, actor = member) => post(actor,
    `<MsgType>text</MsgType><MsgId>${++sequence}</MsgId><Content><![CDATA[${line}]]></Content>`);
  const start = async (actor = member) => {
    const offset = sent.length;
    const count = f.claude.sessions.length;
    await text('ruddan run ask-permission', actor);
    await waitFor(() => f.claude.sessions.length === count + 1 && sent.length >= offset + 2, '收到派活和审批通知');
    await settled();
    return sent.slice(offset);
  };
  const click = (card: Card, index: number, actor = member) => post(actor,
    `<MsgType>event</MsgType><Event>template_card_event</Event><CardType>button_interaction</CardType>` +
    `<TaskId>${card.task_id}</TaskId><EventKey>${card.button_list[index]!.key}</EventKey>` +
    `<ResponseCode>unused-${randomUUID()}</ResponseCode>`);
  const request = async () => {
    const messages = await start();
    const cards = messages.filter(d => d.msgtype === 'template_card');
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.touser, member);
    const card = cards[0]!.template_card!;
    assert.match(card.sub_title_text, /\[R-[A-F0-9]{10}\]/);
    assert.match(card.sub_title_text, /运行 npm test/);
    assert.equal(card.button_list.length, 2);
    return card;
  };
  const restart = async () => { await f.restart(); base = await listen(); };
  return { f, rule, binding, list, start, sent, settled, text, request, click, restart };
}

it('企业微信 · 实际回调按成员和任务核对，重复和相反点击都只能批准一次，重启不再执行', async t => {
  const { f, click, text, request, sent, settled, list, restart } = await fixture(t);
  const card = await request();
  const thread = f.app.orchestrator.listThreads()[0]!;
  const session = f.claude.sessions[0]!;
  assert.equal(thread.mode, 'supervised');
  assert.equal(thread.projectId, f.repo);
  const baseline = list().recent.length;
  await click(card, 0, peer);
  await click(card, 1, senderOnly);
  await click(card, 1, 'other-user');
  await settled();
  assert.equal(list().recent.length, baseline);
  const value = card.button_list[0]!.key.split(':')[1]!;
  await text('ruddan approve ' + value, peer);
  await settled();
  assert.deepEqual(session.received, ['write:ask-permission']);
  await Promise.all([click(card, 0), click(card, 0)]);
  await settled();
  assert.ok(sent.some(d => d.text?.content.includes('已提交这次决定')));
  await click(card, 1);
  await text('ruddan reject ' + value);
  await settled();
  assert.deepEqual(session.received, ['write:ask-permission', 'respond:req-1-1:allow']);
  const resolved = () => f.events(thread.id).filter(e => e.type === 'inbox.resolved' && e.by === 'im:wecom:' + member);
  assert.equal(resolved().length, 1);
  assert.equal(list().recent.filter(r => r.action === 'approval' && r.direction === 'in' && r.state === 'replied').length, 1);
  assert.doesNotMatch(JSON.stringify(list()), /approval:|unused-|synthetic-update-handle|npm test/);
  assert.ok(!JSON.stringify(list()).includes(value));
  session.finishTurn();
  await waitFor(() => list().bindings[0]?.activeJobs === 0, '本轮已结束');
  await settled();
  const count = sent.length;
  await restart();
  await click(card, 0);
  await settled();
  assert.equal(sent.length, count);
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(resolved().length, 1);
});

it('企业微信 · 同一人两项待办不能串卡，拒绝只回到对应智能体，另一张在 24 小时边界失效', async t => {
  const { f, click, request, settled, list } = await fixture(t);
  const at = Date.now();
  let now = at;
  t.mock.method(f.app.orchestrator, 'now', () => now);
  const first = await request();
  const second = await request();
  const qty = list().recent.length;
  await click({ ...second, task_id: first.task_id }, 0);
  await settled();
  assert.equal(list().recent.length, qty);
  now = at + CARD_TTL - 1;
  await click(second, 1);
  await settled();
  assert.deepEqual(f.claude.sessions[1]!.received, ['write:ask-permission', 'respond:req-2-1:deny']);
  now = at + CARD_TTL;
  await click(first, 0);
  await settled();
  assert.deepEqual(f.claude.sessions[0]!.received, ['write:ask-permission']);
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length, 1);
  assert.ok(list().recent.some(r => r.action === 'approval' && r.direction === 'in' && r.state === 'stale'));
});

it('企业微信 · 只能派活的本人看不到私聊按钮和审批口令，隐私切换永久撤回旧卡', async t => {
  const { f, start, request, click, settled, sent } = await fixture(t);
  const restricted = await start(senderOnly);
  assert.ok(restricted.every(d => d.touser === senderOnly));
  assert.match(JSON.stringify(restricted), /请到 Ruddan/);
  assert.doesNotMatch(JSON.stringify(restricted), /approval:|template_card|ruddan approve|npm test/);
  const card = await request();
  await f.call('settings.update', { patch: { notifications: { privacyMode: true } } });
  sent.length = 0;
  await start();
  await f.call('settings.update', { patch: { notifications: { privacyMode: false } } });
  await click(card, 0);
  await settled();
  assert.doesNotMatch(JSON.stringify(sent), /approval:|template_card|ruddan approve|npm test|ask-permission|R-[A-F0-9]{10}/);
  assert.ok(f.claude.sessions.every(s => s.received.length === 1));
  assert.equal(f.app.orchestrator.store.listOpenInboxItems().length, 3);
});

it('企业微信 · 切回文字后只响应新待办的完整命令，旧卡不能处理新任务', async t => {
  const { f, start, rule, binding, request, click, settled, text } = await fixture(t);
  const old = await request();
  await f.call('im.save', { commandId: randomUUID(), binding: { ...rule, approvalCards: false },
    edit: { id: binding.id, expectedRevision: binding.revision } });
  const replies = await start();
  assert.ok(replies.every(r => r.msgtype === 'text'));
  const command = replies.flatMap(r => r.text?.content.match(/ruddan reject [\w-]+/)?.[0] ?? [])[0];
  assert.ok(command);
  await click(old, 0);
  await settled();
  const current = f.claude.sessions.at(-1)!;
  assert.deepEqual(current.received, ['write:ask-permission']);
  await text(command);
  await text(command);
  await settled();
  assert.deepEqual(current.received, ['write:ask-permission', 'respond:req-2-1:deny']);
});
