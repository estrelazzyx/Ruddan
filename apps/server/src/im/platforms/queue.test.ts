/** 本机回环与模拟回执。每次只阻塞测试驱动的启动准备，不等待真实平台。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { ImRule } from '@marina/contracts';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';

async function queueHost(t: TestContext, locale: 'zh' | 'en' = 'zh') {
  const delivered: string[] = [];
  let fail = false;
  const f = await jobHost(t, { imFetch: async (url, init) => {
    assert.equal(new URL(String(url)).hostname, 'api.telegram.org');
    delivered.push(JSON.parse(String(init?.body)).text);
    if (fail) { fail = false; throw new Error('模拟回执中断'); }
    return Response.json({ ok:true });
  } });
  const credentials = { secret:'fake-header', botToken:'321:local' };
  const rule: ImRule = { name:'local', platform:'telegram', environmentId:f.app.getStatus().environmentId, projectId:f.repo,
    driverId:'claude', chatIds:['11','22'], senderIds:['1','2'], approverIds:['2'], privacy:false, enabled:true, locale };
  const { binding } = await f.call('im.save', { binding:rule,
    credentials, commandId:randomUUID() });
  const revision = { id:binding.id, expectedRevision:binding.revision };
  const bots = () => f.app.ctx.bots;
  const listing = () => bots().repo.list('');
  const drained = () => !listing().recent.some(row => row.state === 'working' || row.state === 'queued');
  let seq = 0;
  const post = (text:string, actor = 1, chat = 11, event = ++seq) => {
    const body = Buffer.from(JSON.stringify({ update_id:event, message:{ from:{id:actor}, chat:{id:chat}, text:'ruddan '+text } }));
    assert.equal(bots().receive(binding.id, { headers:{'x-telegram-bot-api-secret-token':credentials.secret}, body }).status, 200);
  };
  async function ask(actor = 1, chat = 11, ref = '') {
    const count = delivered.length;
    post(('status ' + ref).trim(),actor,chat);
    await waitFor(() => delivered.length > count, '进度查询不等待程序就绪');
    return delivered[count]!;
  }
  return { f, post, ask, listing, drained, revision, delivered, failOnce: () => { fail = true; } };
}

it('FR-ORG-07 只有原会话本人可看到准备与排队数，按任务号查询不附带其他请求', async t => {
  const { f, post, ask, drained } = await queueHost(t, 'en');
  const gate = f.pauseNextLaunch();
  try {
    post('run hang');
    await waitFor(gate.entered, '进入启动准备');
    post('run private-first');
    assert.match(await ask(), /1 preparing · 1 queued/);
    assert.equal(await ask(2), 'No matching tasks in this chat.');
    assert.equal(await ask(1,22), 'No matching tasks in this chat.');
    assert.equal(await ask(1,11,'R-0000000000'), 'No matching tasks in this chat.');
    post('run someone-else',2);
    post('run another-chat',1,22);
    assert.match(await ask(2), /1 queued/);
    assert.match(await ask(1,22), /1 queued/);
    const result = await ask();
    assert.match(result, /1 preparing · 1 queued/);
    assert.doesNotMatch(result, /private-first|someone-else|another-chat|R-[0-9A-F]{10}/);
  } finally { gate.release(); }
  await waitFor(drained, '原任务全部离开队列');
  assert.equal(f.app.orchestrator.listThreads().length,4);
});

for (const toggle of ['privacyMode','enabled'] as const) {
  it('FR-ORG-07 隐私或通知关闭时收到的任务不会在重新开启后补报数量 · ' + toggle, async t => {
    const { f, post, ask, drained } = await queueHost(t);
    const gate = f.pauseNextLaunch();
    const hide = (value:boolean) => f.call('settings.update',{patch:{notifications:toggle==='enabled'
      ? {enabled:!value} : {privacyMode:value}}});
    try {
      await hide(true);
      post('run hang');
      await waitFor(gate.entered, '进入启动准备');
      post('run never-share');
      assert.match(await ask(), /隐私保护已开启/);
      await hide(false);
      assert.equal(await ask(), '当前会话没有可查询的任务。');
      post('run hang');
      assert.equal(await ask(), '你在本会话的最近任务\n排队中 1 项');
    } finally { gate.release(); }
    await waitFor(drained, '任务完成准备');
    const result = await ask();
    assert.equal(result.match(/R-[0-9A-F]{10}/g)?.length,1);
    assert.doesNotMatch(result, /never-share|准备中|排队中/);
  });
}

it('FR-ORG-07 重发查询时重新读取已开始的对话，不能把旧的准备和排队数发回去', async t => {
  const { f, post, ask, listing, delivered, failOnce, drained, revision } = await queueHost(t);
  const gate = f.pauseNextLaunch();
  try {
    post('run hang');
    await waitFor(gate.entered, '进入启动准备');
    post('run hang');
    failOnce();
    assert.match(await ask(), /准备中 1 项 · 排队中 1 项/);
  } finally { gate.release(); }
  await waitFor(drained, '两条任务已派发');
  const old = listing().recent.find(item => item.action==='status' && item.canRetry);
  assert.ok(old);
  const count = delivered.length;
  await f.call('im.retry', { ...revision, deliveryId:old.id });
  await waitFor(() => delivered.length>count && drained(), '重发完成');
  const reply = delivered.at(-1)!;
  assert.equal(new Set(reply.match(/R-[0-9A-F]{10}/g)).size,2);
  assert.doesNotMatch(reply, /准备中|排队中|hang/);
  assert.deepEqual(f.claude.sessions.map(s=>s.received), [['write:hang'],['write:hang']]);
});

it('FR-ORG-07 达到十二项并发上限时明确未排队，重复回调和释放名额均不自动派活', async t => {
  const { f, post, listing, drained, delivered } = await queueHost(t);
  for (let i=0; i<12; i++) post('run hang');
  const active = () => listing().bindings[0]?.activeJobs;
  await waitFor(() => active()===12 && drained(), '占用十二个测试名额', 12000);
  const count = delivered.length;
  post('run no-room',1,11,999);
  post('run no-room',1,11,999);
  await waitFor(() => delivered.length > count && drained(), '告知暂时无法接受新的派活');
  assert.equal(delivered.length,count+1);
  assert.match(delivered.at(-1)!, /未排队/);
  assert.doesNotMatch(delivered.at(-1)!, /no-room|R-[0-9A-F]{10}|检查项目/);
  assert.equal(f.app.orchestrator.listThreads().length,12);
  f.claude.sessions[0]!.finishTurn();
  await waitFor(() => active()===11 && drained(), '释放一个名额');
  post('run no-room',1,11,999);
  await f.restart();
  await waitFor(drained, '重启后处理完回执');
  assert.equal(f.app.orchestrator.listThreads().length,12);
});
