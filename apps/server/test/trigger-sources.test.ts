import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { ManualClock, minute, revision } from './trigger-fixture.ts';

it('FR-ORG-05/07 同名同账号任务，机器人回查和审批仅属于对应的对话', async t => {
  const clock = new ManualClock();
  const replies: { text: string; reply_markup?: { inline_keyboard: { callback_data: string }[][] } }[] = [];
  const f = await jobHost(t, { triggerClock: clock, imFetch: async (_url, init) => {
    replies.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  } });
  const { url } = await f.app.listen(0);
  const common = { environmentId: f.app.getStatus().environmentId, driverId: 'claude', projectId: f.repo, name: '日常检查' };
  const { trigger } = await f.call('trigger.save', { commandId: randomUUID(), rule: {
    ...common, prompt: 'ask-permission', precheckTimeoutMs: 5000,
    when: { kind: 'interval', minutes: 1, maxCatchUp: 1, misfire: 'skip' },
  } });
  const credentials = { secret: 'mock_header_123456', botToken: '8675309:mock_bot_123456', botUsername: 'Ruddan_test_bot' };
  const { binding } = await f.call('im.save', { commandId: randomUUID(), credentials, binding: {
    ...common, platform: 'telegram', enabled: true, privacy: false, locale: 'zh',
    chatIds: ['123'], senderIds: ['17'], approverIds: ['25'],
  } });
  const post = (data: object) => fetch(url + binding.callbackPath, { method: 'POST', body: JSON.stringify(data),
    headers: { 'X-Telegram-Bot-Api-Secret-Token': credentials.secret, 'content-type': 'application/json' } });
  const active = await f.call('trigger.setEnabled', { ...revision(trigger), enabled: true });
  const runs = () => f.app.ctx.triggers.repo.list(url).runs;
  clock.advance(minute);
  await waitFor(() => runs()[0]?.state === 'waiting', '定时任务等待审批');
  const scheduled = runs()[0]!.threadId!;
  assert.equal(replies.length, 0);
  assert.deepEqual((await f.call('im.list', {})).tasks, []);
  const result = await post({ update_id: 1, message: { from: { id: 17 }, chat: { id: 123 }, text: 'ruddan run ask-permission' } });
  assert.equal(result.ok, true);
  await waitFor(() => replies.some(r => r.reply_markup), '机器人自己的审批卡');
  const jobs = (await f.call('im.list', {})).tasks!;
  assert.equal(jobs.length, 1);
  assert.notEqual(jobs[0]?.threadId, scheduled);
  assert.ok(replies.every(r => !r.text.includes(scheduled)));
  assert.equal(runs().length, 1);
  const action = replies.find(r => r.reply_markup)!.reply_markup!.inline_keyboard[0]![0]!.callback_data;
  const ack = await post({ update_id: 2, callback_query: {
    id: 'simulated', data: action, from: { id: 25 }, message: { from: { id: 8675309 }, chat: { id: 123 } },
  } });
  assert.equal(ack.ok, true);
  const [first, second] = f.claude.sessions;
  await waitFor(() => second!.received.length === 2, '机器人对话收到批准');
  assert.deepEqual(first!.received, ['write:ask-permission']);
  assert.deepEqual(second!.received, ['write:ask-permission', 'respond:req-2-1:allow']);
  assert.equal(runs()[0]?.state, 'waiting');
  const [item] = f.app.orchestrator.store.listOpenInboxItems(scheduled);
  assert.ok(item);
  await f.call('trigger.setEnabled', { ...revision(active.trigger), enabled: false });
  await f.call('inbox.resolve', { itemId: item.id, response: { optionId: 'deny' } });
  await waitFor(() => first!.received.length === 2, '定时任务收到本机单独的拒绝');
  assert.deepEqual(first!.received, ['write:ask-permission', 'respond:req-1-1:deny']);
  assert.ok(f.events(scheduled).some(e => e.type === 'inbox.resolved' && e.by === null));
  assert.ok(f.events(jobs[0]!.threadId).some(e => e.type === 'inbox.resolved' && e.by === 'im:telegram:25'));
  assert.equal(replies.filter(r => r.reply_markup).length, 1);
});
