import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import type { ImBinding, ImRule, ProviderInstanceConfig } from '@marina/contracts';
import { jobHost } from './job-host.ts';
import { ManualClock, minute, revision } from './trigger-fixture.ts';
import { waitFor } from './helpers.ts';

async function configured(t: TestContext) {
  const outgoing: {chat_id: string; text: string}[] = [];
  const credentials = { secret: 'local_fixture_1', botToken: '907800:local_account_test' };
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock, imFetch: async (url, init) => {
    assert.equal(String(url), 'https://api.telegram.org/bot'+credentials.botToken+'/sendMessage');
    outgoing.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  } }, [], ['claude']);
  const config = (label: string): ProviderInstanceConfig => ({
    label, driverId: 'claude', program: process.execPath, dataDir: null, args: [],
    env: { MARINA_GROUP: label }, maxConcurrentTurns: 1,
  });
  const { instance } = await f.call('provider.saveInstance', { config: config('original') });
  const change = () => f.call('provider.saveInstance', {
    id: instance.id, expectedUpdatedAt: instance.updatedAt, config: config('replacement'),
  });
  const rule: ImRule = {
    name: '用量归属', platform: 'telegram', environmentId: f.app.getStatus().environmentId,
    projectId: f.repo, driverId: 'claude', providerInstanceId: instance.id,
    model: 'claude-sonnet-5-6', effort: 'max', enabled: true, privacy: false, locale: 'zh',
    chatIds: ['123'], senderIds: ['17'], approverIds: ['25'],
  };
  const bind = async (binding: ImRule, previous?: ImBinding) => (await f.call('im.save', {
    binding, commandId: randomUUID(),
    ...(previous ? { edit: { id: previous.id, expectedRevision: previous.revision } } : { credentials }),
  })).binding;
  const bot = await bind(rule);
  const send = async () => {
    const {url} = await f.app.listen(0);
    const response = await fetch(url+bot.callbackPath, {
      method: 'POST', headers: { 'content-type':'application/json', 'X-Telegram-Bot-Api-Secret-Token': credentials.secret },
      body: JSON.stringify({update_id:1, message: {chat:{id:123}, from:{id:17}, text:'ruddan run verify-config'}}),
    });
    assert.equal(response.status,200);
    await waitFor(()=>f.claude.sessions.length>0,'已选择的账号启动');
    return f.claude.sessions[0]!;
  };
  return { f, clock, config, instance, change, bind, bot, rule, send, outgoing };
}

it('FR-ORG-08 · 启用机器人时不能从旧账号编辑页改变实际派活的程序配置，重启仍使用原实例',async t=>{
  const { f, instance, change, send }=await configured(t);
  await f.restart();
  const status = await change().then(()=> 'saved', (e: {code:string})=>e.code);
  const session = await send();
  assert.deepEqual([status, session.input.env?.MARINA_GROUP], ['conflict','original']);
  const thread = f.app.orchestrator.getThread(session.input.threadId)!;
  assert.equal(thread.provider.instanceId, instance.id);
  assert.equal(thread.cwd,f.repo);
  assert.equal(session.input.env?.HOME,instance.dataDir);
  assert.deepEqual([session.input.model, thread.effort, session.input.mode], ['claude-sonnet-5-6','max','supervised']);
  assert.deepEqual(session.received,['write:verify-config']);
});

it('FR-ORG-08 · 共享账号要等最后一个机器人暂停或换绑后才能改；其余账号可正常编辑',async t=>{
  const { f, config, instance, change, bot, rule, bind }=await configured(t);
  const other=await bind({...rule,name:'第二个绑定'});
  await bind({...rule,enabled:false},bot);
  await assert.rejects(change(),{code:'conflict'});
  const {instance: second}=await f.call('provider.saveInstance',{config:config('another')});
  await bind({...rule,providerInstanceId:second.id},other);
  const {instance: updated}=await change();
  assert.equal(updated.id,instance.id);
  assert.equal(updated.dataDir,instance.dataDir);
  assert.equal(updated.env.MARINA_GROUP,'replacement');
  const rows=(await f.call('provider.instanceSettings',{})).instances;
  assert.equal(rows.find(s=>s.id===second.id)?.usedByBot,true);
  assert.equal(rows.find(s=>s.id===instance.id)?.usedByBot,undefined);
});

it('FR-ORG-05/08/09 · 机器人暂停后工作流第二步仍占用同一账号，重启按预定账号执行',async t=>{
  const {f,clock,bot,rule,instance,bind,change}=await configured(t);
  const {trigger}=await f.call('trigger.save',{commandId:randomUUID(),rule:{
    projectId:f.repo, environmentId:rule.environmentId, driverId:'codex', name:'每日复核',prompt:'整理变更',
    precheckTimeoutMs:2000,when:{kind:'interval',minutes:1,misfire:'skip',maxCatchUp:1},
    steps:[{kind:'agent',driverId:'claude',providerInstanceId:instance.id,
      model:rule.model,effort:rule.effort,prompt:'按个人配置复核'}],
  }});
  await f.call('trigger.setEnabled',{...revision(trigger),enabled:true});
  const profile=async()=> (await f.call('provider.instanceSettings',{})).instances.find(i=>i.id===instance.id)!;
  const busy=await profile();
  assert.ok(busy.usedByBot && busy.usedByTrigger);
  await bind({...rule,enabled:false},bot);
  await f.restart();
  await assert.rejects(change(),{code:'conflict'});
  const reserved=await profile();
  assert.ok(!reserved.usedByBot && reserved.usedByTrigger);
  const queued=(await f.call('trigger.list',{})).rules[0]!;
  assert.equal(queued.stepAccounts?.[0],instance.label);
  clock.advance(minute);
  await waitFor(()=>f.app.ctx.triggers.repo.list('').runs[0]?.state==='completed','后续步骤完成');
  assert.equal(f.codex.sessions.length,1);
  assert.equal(f.claude.sessions.length,1);
  const worker=f.claude.sessions[0]!;
  const chat=f.app.orchestrator.getThread(worker.input.threadId)!;
  assert.equal(chat.provider.instanceId,instance.id);
  assert.equal(chat.effort,rule.effort);
  assert.deepEqual([worker.input.mode,worker.input.model,worker.input.cwd],['supervised',rule.model,f.repo]);
  assert.equal(worker.input.env?.HOME,instance.dataDir);
  assert.equal(worker.input.env?.MARINA_GROUP,'original');
  await f.call('trigger.setEnabled',{...revision(queued),enabled:false});
  assert.equal((await change()).instance.env.MARINA_GROUP,'replacement');
});
