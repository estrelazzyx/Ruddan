/** Six real HTTP callbacks to one isolated Ruddan host. The driver and all outbound requests are simulated. */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { ImPlatform } from '@marina/contracts';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';
import { discord, feishu, hook, json, sample, simulatedDelivery, slack, wecom, type Hook } from './loopback.test.fixture.ts';

async function callback(base: string, path: string, request: Hook) {
  assert.equal(new URL(base).hostname, '127.0.0.1');
  const query = request.query ? '?' + request.query.toString() : '';
  const response = await fetch(base + path + query, {
    redirect: 'error', method: request.method ?? 'POST', headers: { 'content-type': 'application/json', ...request.headers },
    body: request.body,
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.text();
}

it('FR-ORG-07 · 六家 HTTP 请求经绑定创建监督线程，从实际投递中取得按钮或口令，审批只执行一次', async t => {
  const { notifications, imFetch } = simulatedDelivery();
  const f = await jobHost(t, { imFetch });
  const base = (await f.app.listen(0)).url;
  assert.equal(new URL(base).hostname, '127.0.0.1');
  const hosts: Record<ImPlatform, string> = {
    feishu: 'open.feishu.cn', telegram: 'api.telegram.org', dingtalk: 'api.dingtalk.com',
    wecom: 'qyapi.weixin.qq.com', slack: 'slack.com', discord: 'discord.com',
  };
  const settled = () => waitFor(() => !f.app.ctx.bots.repo.list(base).recent.some(
    r => r.state === 'queued' || r.state === 'working'), '机器人收发队列完成');
  for (const platform of Object.keys(sample) as ImPlatform[]) {
    await t.test(platform, async () => {
      const { chat, credentials } = sample[platform];
      const { binding } = await f.call('im.save', { commandId: randomUUID(), credentials, binding: {
        name: 'local-' + platform, platform, environmentId: f.app.getStatus().environmentId, projectId: f.repo, driverId: 'claude',
        ...(platform==='wecom' ? {approvalCards:false} : {}), // 保留文字兼容路径，原生按钮由各平台专项覆盖。
        senderIds: ['33'], approverIds: ['33'], chatIds: [chat], privacy: false, enabled: true, locale: 'zh',
      } });
      const send = (input: Hook) => callback(base, binding.callbackPath, input);
      if (platform === 'wecom') assert.equal(await send(wecom('test+123', true)), 'test+123');
      if (platform === 'feishu') assert.deepEqual(JSON.parse(await send(feishu({
        type: 'url_verification', challenge: 'challenge', token: 'verify',
      }))), { challenge: 'challenge' });
      if (platform === 'discord') assert.equal(JSON.parse(await send(discord({ type: 1 }))).type, 1);
      if (platform === 'slack') assert.deepEqual(JSON.parse(await send(slack({
        type: 'url_verification', challenge: 'challenge',
      }))), { challenge: 'challenge' });

      const before = f.claude.sessions.length;
      const start = notifications.length;
      const request = hook(platform, '100', '33');
      const receipt = await send(request);
      if (platform === 'dingtalk') assert.deepEqual(JSON.parse(receipt), { msgtype: 'empty' });
      if (platform === 'discord') assert.equal(JSON.parse(receipt).data.flags, 64);
      await send(request);
      await settled();
      assert.equal(f.claude.sessions.length, before + 1);
      const session = f.claude.sessions[before]!;
      assert.deepEqual(session.received, ['write:ask-permission']);
      const thread = f.app.orchestrator.listThreads().find(row => row.title.startsWith('[local-' + platform + ']'));
      assert.ok(thread);
      assert.equal(thread.mode, 'supervised');
      assert.equal(thread.projectId, f.repo);
      assert.ok(f.events(thread.id).some(e => e.type === 'notice' && e.source?.origin === 'im' && e.source.external));

      const delivered = notifications.slice(start);
      assert.ok(delivered.every(n => n.host === hosts[platform]), delivered.map(n => n.host).join(', '));
      const choices = delivered.map(n => n.body).join('\n').match(/approval:[\w-]+:(?:approve|reject)|ruddan (?:approve|reject) [\w-]+/g);
      assert.ok(choices && choices.length === 2, 'one pair of real decisions per task');
      const ref = thread.title.match(/\bR-[0-9A-F]{10}\b/)?.[0];
      assert.ok(ref && delivered.every(n=>n.body.includes(ref)), platform+' 应让派活和审批任务号一致');
      const check = async (event:string, code:string, label:string) => {
        const initial = notifications.length;
        const request=hook(platform,event,'33',undefined,code);
        await send(request);
        await send(request);
        await settled();
        assert.equal(notifications.length,initial+1,platform+' 重复查询只回复一次');
        const text=notifications.at(-1)!.body;
        assert.ok(text.includes(ref) && text.includes(label),platform+' 状态错误');
        assert.doesNotMatch(text,/npm test|approval:|ruddan approve|ask-permission/);
        assert.equal(f.claude.sessions.length,before+1);
      };
      await check('104','','等待审批');
      const [first, other] = before % 2 ? [...choices].reverse() : choices;
      const choice = hook(platform, '102', '33', first);
      await send(hook(platform, '101', '77', first));
      await settled();
      assert.deepEqual(session.received, ['write:ask-permission']);
      const ack = await send(choice);
      if (platform === 'telegram') assert.deepEqual(JSON.parse(ack), { method: 'answerCallbackQuery', callback_query_id: 'cq102' });
      if (platform === 'discord') assert.equal(JSON.parse(ack).type, 6);
      await send(choice);
      await send(hook(platform, '103', '33', other));
      await settled();
      assert.deepEqual(session.received, ['write:ask-permission', `respond:req-${session.number}-1:${before % 2 ? 'deny' : 'allow'}`]);
      assert.equal(f.app.orchestrator.store.listOpenInboxItems(thread.id).length, 0);
      session.finishTurn();
      // The final turn event reaches the outbox on a microtask. A temporarily empty queue
      // does not mean the previous platform's final notification has been delivered.
      await waitFor(() => f.app.ctx.bots.repo.list(base).recent.some(r =>
        r.bindingId === binding.id && r.direction === 'out' && r.action === 'ready' && r.state === 'sent'
      ), platform + ' 完成通知已送模拟出口');
      await settled();
      await check('105',ref,'本轮已结束');
      assert.ok(notifications.slice(start).every(n => n.host === hosts[platform]));
      const listing = f.app.ctx.bots.repo.list(base);
      assert.equal(listing.bindings.find(b => b.id === binding.id)?.activeJobs, 0);
      const records = listing.recent.filter(r => r.bindingId === binding.id);
      assert.ok(records.filter(r => r.direction === 'out').every(r => r.state === 'sent'));
      assert.equal(records.filter(r => r.direction === 'in' && r.action === 'run').length, 1);
      assert.equal(records.filter(r => r.direction === 'in' && r.action === 'approval').length, 2);
    });
  }
});

// 状态回查可能正在等待应用授权，真实会话仍会继续。不要把认证开始时的旧进度发送出去。
for (const platform of ['feishu','dingtalk','wecom'] as const) {
  it('FR-ORG-07 等待应用凭证时原任务已结束，查询按实际发送时的状态回复 · ' + platform, async t => {
    const { notifications, imFetch } = simulatedDelivery(30);
    let pause = false;
    let waiting = false;
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const f = await jobHost(t, { imFetch: async (url, init) => {
      if (pause && /\/(?:internal|accessToken|gettoken)$/.test(new URL(String(url)).pathname)) {
        waiting = true;
        await pending;
      }
      return imFetch(url, init);
    } });
    const { url } = await f.app.listen(0);
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const { chat, credentials } = sample[platform];
    const { binding } = await f.call('im.save', { commandId: randomUUID(), credentials, binding: {
      name: 'test-' + platform, platform, environmentId: f.app.getStatus().environmentId, projectId: f.repo, driverId: 'claude',
      senderIds: ['33'], approverIds: ['33'], chatIds: [chat], privacy: false, enabled: true, locale: 'zh',
    } });
    const send = (input: Hook) => callback(url, binding.callbackPath, input);
    const drained = () => !f.app.ctx.bots.repo.list(url).recent.some(r => r.state === 'queued' || r.state === 'working');
    await send(hook(platform, '201', '33'));
    await waitFor(() => notifications.length >= 2 && drained(), '审批与受理回执均已到达');
    const ref = notifications[0]!.body.match(/R-[0-9A-F]{10}/)?.[0];
    assert.ok(ref);
    const start = notifications.length;
    const [thread] = f.app.orchestrator.listThreads();
    const [card] = f.app.orchestrator.store.listOpenInboxItems(thread!.id);
    assert.ok(card);
    pause = true;
    try {
      await send(hook(platform, '202', '33', undefined, ref));
      await waitFor(() => waiting, '模拟平台尚未颁发访问凭证');
      await f.call('inbox.resolve', { itemId: card.id, response: { optionId: 'allow' } });
      await waitFor(() => f.claude.sessions[0]!.received.length === 2, '本机已经处理审批');
      f.claude.sessions[0]!.finishTurn();
      await waitFor(() => f.app.ctx.bots.repo.list(url).bindings[0]!.activeJobs === 0, '任务已完成');
      assert.equal(notifications.length, start);
    } finally { pause = false; resume(); }
    await waitFor(drained, '查询与完成通知均已发出');
    assert.equal(notifications.length, start + 2);
    const reply = notifications[start]!.body;
    assert.ok(reply.includes(ref));
    assert.doesNotMatch(reply, /等待审批|approval:|ruddan approve|ask-permission/);
    assert.match(reply, /本轮已结束/);
    assert.equal(f.claude.sessions.length, 1);
    assert.deepEqual(f.claude.sessions[0]!.received, ['write:ask-permission','respond:req-1-1:allow']);
  });
}

for (const platform of ['telegram','slack','discord'] as const) {
  it('FR-ORG-07 查询在途断开，重启仅发送排队结果，手动重发不重做审批 · ' + platform, async t => {
    const { notifications, imFetch } = simulatedDelivery();
    let hold = false;
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const f = await jobHost(t, { imFetch: async (url, init) => {
      const report = await imFetch(url, init);
      if (hold) await paused;
      return report;
    } });
    const { chat, credentials } = sample[platform];
    const { binding } = await f.call('im.save', { commandId: randomUUID(), credentials, binding: {
      name: 'direct-' + platform, platform, environmentId: f.app.getStatus().environmentId, projectId: f.repo, driverId: 'claude',
      senderIds: ['33'], approverIds: ['33'], chatIds: [chat], privacy: false, enabled: true, locale: 'zh',
    } });
    let base = (await f.app.listen(0)).url;
    const send = (input: Hook) => callback(base, binding.callbackPath, input);
    const recent = () => f.app.ctx.bots.repo.list(base).recent;
    const drained = () => !recent().some(r => r.state === 'queued' || r.state === 'working');
    const task = hook(platform, '301', '33');
    await send(task);
    await waitFor(() => notifications.length >= 2 && drained(), '审批卡与受理回执已到达');
    const start = notifications.length;
    const text = notifications.map(data => data.body).join('\n');
    const choice = text.match(/approval:[\w-]+:approve/)?.[0];
    const ref = text.match(/R-[0-9A-F]{10}/)?.[0];
    assert.ok(ref && choice);
    const request = hook(platform,'302','33',undefined,ref);
    hold = true;
    try {
      await send(request);
      await waitFor(() => notifications.length > start, '第一份查询已交平台，回执暂缺');
      assert.match(notifications[start]!.body, /等待审批/);
      await send(hook(platform,'303','33',undefined,ref));
      await waitFor(() => recent().some(r => r.direction === 'out' && r.action === 'status' && r.state === 'queued'), '第二份查询尚未发送');
      await send(hook(platform,'304','33',choice));
      await waitFor(() => f.claude.sessions[0]!.received.length === 2, '授权成员已提交决定');
      f.claude.sessions[0]!.finishTurn();
      await waitFor(() => recent().some(r => r.action === 'ready' && r.state === 'queued'), '完成通知仍在排队');
      hold = false;
      await f.restart();
    } finally { resume(); }
    base = (await f.app.listen(0)).url;
    await waitFor(drained, '重启后补齐排队的回执');
    const unknown = recent().find(r => r.direction === 'out' && r.action === 'status' && r.state === 'uncertain');
    assert.ok(unknown?.canRetry);
    assert.equal(notifications.length, start + 4);
    assert.match(notifications[start + 1]!.body, /本轮已结束/);
    assert.ok(notifications.slice(start + 1).every(n => !/等待审批|approval:/.test(n.body)));
    await send(request);
    await send(task);
    await send(hook(platform,'304','33',choice));
    await waitFor(drained, '重投事件对账完成');
    assert.equal(notifications.length, start + 4);
    await f.call('im.retry', { id:binding.id, expectedRevision:binding.revision, deliveryId:unknown.id });
    await waitFor(drained, '手动重发完成');
    assert.equal(notifications.length, start + 5);
    assert.match(notifications.at(-1)!.body, /本轮已结束/);
    assert.equal(f.claude.sessions.length, 1);
    assert.deepEqual(f.claude.sessions[0]!.received, ['write:ask-permission','respond:req-1-1:allow']);
  });
}

// 查询和审批不依赖程序解析。尚未创建对话时也要如实告诉原发起人正在准备和排队的数量。
it('FR-ORG-07 · 六个平台在程序就绪前可查询已接收的任务，处理后不再计入队列', async t => {
  for (const platform of Object.keys(sample) as ImPlatform[]) {
    await t.test(platform, async () => {
      const { notifications, imFetch } = simulatedDelivery();
      const f = await jobHost(t, { imFetch });
      const base = (await f.app.listen(0)).url;
      const { chat, credentials } = sample[platform];
      const { binding } = await f.call('im.save', { commandId: randomUUID(), credentials, binding: {
        name: 'queue-' + platform, platform, environmentId: f.app.getStatus().environmentId, projectId: f.repo,
        driverId: 'claude', senderIds: ['33'], approverIds: ['33'], chatIds: [chat], privacy: false, enabled: true, locale: 'zh',
      } });
      const send = (event: string, query?: string) => callback(base, binding.callbackPath, hook(platform,event,'33',undefined,query));
      const gate = f.pauseNextLaunch();
      try {
        await send('401');
        await waitFor(gate.entered, '第一条已进入启动准备');
        await send('402');
        await send('402');
        await send('403','');
        await waitFor(() => notifications.length > 0, '不等待任务启动即可查询');
        assert.equal(f.claude.sessions.length, 0);
        const body = notifications[0]!.body;
        assert.match(body,/准备中 1 项/);
        assert.match(body,/排队中 1 项/);
        assert.doesNotMatch(body,/ask-permission|R-[0-9A-F]{10}|没有可查询|approval:/);
      } finally { gate.release(); }
      const drained = () => !f.app.ctx.bots.repo.list(base).recent.some(r => r.state === 'working' || r.state === 'queued');
      await waitFor(() => f.claude.sessions.length === 2 && drained(), '两条派活均已送达');
      const before = notifications.length;
      await send('404','');
      await waitFor(() => notifications.length > before && drained(), '刷新任务进度');
      const status = notifications.at(-1)!.body;
      assert.equal(new Set(status.match(/R-[0-9A-F]{10}/g)).size,2);
      assert.doesNotMatch(status,/准备中|排队中|ask-permission/);
      assert.deepEqual(f.claude.sessions.map(s => s.received), [['write:ask-permission'],['write:ask-permission']]);
    });
  }
});

it('FR-ORG-15 · 六平台先验签收件，停机后重开只核对原派活，重复回调与审批都不重放',async t=>{
  const {listenReceiver}=await import('../relay/transport.ts');
  const {imFetch,notifications}=simulatedDelivery();
  let service='';
  const f=await jobHost(t,{imFetch:(url,init)=>new URL(String(url)).origin===service?fetch(url,init):imFetch(url,init)});
  const entries=await Promise.all((Object.keys(sample) as ImPlatform[]).map(async platform=>{
    const {chat,credentials}=sample[platform];
    const rule={name:'relay-'+platform,platform,environmentId:f.app.getStatus().environmentId,projectId:f.repo,driverId:'claude',
      chatIds:[chat],senderIds:['33'],approverIds:['33'],privacy:false,enabled:true,locale:'zh' as const};
    const {binding}=await f.call('im.save',{commandId:randomUUID(),binding:rule,credentials});
    return {rule,binding,route:{id:binding.id,token:randomUUID(),credentials:{platform,...credentials}}};
  }));
  const listener=await listenReceiver({database:':memory:',bindings:entries.map(x=>x.route),fetch:imFetch});
  t.after(()=>listener.close());
  service=listener.url;
  for (const {rule,route,binding} of entries) {
    await f.call('im.save',{commandId:randomUUID(),edit:{id:binding.id,expectedRevision:binding.revision},binding:rule,
      relay:{url:service,token:route.token}});
  }
  const listing=()=>f.app.ctx.bots.repo.list('');
  await waitFor(()=>listing().bindings.every(b=>b.relay?.state==='online'),'全部绑定上线');
  const app=f.app;
  await app.close();
  t.mock.method(app,'close',async()=>{});
  for (const {binding:{platform,callbackPath}} of entries) {
    if (platform==='wecom') assert.equal(await callback(service,callbackPath,wecom('hello',true)),'hello');
    const req=hook(platform,'750','33');
    await callback(service,callbackPath,req);
    await callback(service,callbackPath,req);
    await callback(service,callbackPath,hook(platform,'751','33',platform==='dingtalk'||platform==='wecom'?'ruddan approve test':'approval:test:approve'));
  }
  await waitFor(()=>notifications.length===12,'每平台各一次收件提示与一次审批未生效提示');
  assert.equal(notifications.filter(n=>n.body.includes('任务已排队')).length,6);
  assert.equal(notifications.filter(n=>n.body.includes('审批未生效')).length,6);
  await f.restart();
  await waitFor(()=>listing().offline?.length===6,'六个平台各有一条待确认');
  const restored=listing();
  assert.equal(restored.recent.length,0);
  assert.equal(f.claude.sessions.length,0);
  for (const item of restored.offline!) {
    const binding=restored.bindings.find(b=>b.id===item.bindingId)!;
    const details=await f.call('im.inspectOffline',{id:binding.id,expectedRevision:binding.revision,inputId:item.id});
    assert.equal(details.chatId,sample[binding.platform].chat);
    assert.equal(details.actor,'33');
    assert.equal(details.prompt,'ask-permission');
  }
});

function approvalHook(platform:'wecom'|'dingtalk',card:string,reject=false):Hook {
  const payload=JSON.parse(card);
  if (platform==='wecom') {
    const {task_id,button_list}=payload.template_card;
    return wecom('<xml><ToUserName>corp</ToUserName><FromUserName>33</FromUserName><AgentID>10</AgentID>'+
      '<MsgType>event</MsgType><Event>template_card_event</Event><CardType>button_interaction</CardType>'+
      '<TaskId>'+task_id+'</TaskId><EventKey>'+button_list[reject?1:0].key+'</EventKey></xml>');
  }
  const stamp=String(Date.now());
  const content=JSON.stringify({cardPrivateData:{actionIds:['1'],params:{action:reject?'ruddan_reject':'ruddan_approve'}}});
  return {...json({type:'actionCallback',corpId:'corp',userId:'33',outTrackId:payload.outTrackId,content}),headers:{
    'x-ddpaas-signature-timestamp':stamp,
    'x-ddpaas-signature':createHmac('sha256','local-card').update(stamp).digest('base64'),
  }};
}

for (const platform of ['dingtalk','wecom'] as const) {
  it('FR-ORG-08/15 · '+platform+' 原生卡片通过独立收件机，在线只响应一次，离线不转为待执行决定',async t=>{
    const {listenReceiver}=await import('../relay/transport.ts');
    const {imFetch,notifications}=simulatedDelivery();
    let service='';
    const f=await jobHost(t,{imFetch:(url,init)=>new URL(String(url)).origin===service?fetch(url,init):imFetch(url,init)});
    const {chat}=sample[platform];
    const credentials={...sample[platform].credentials,...(platform==='dingtalk' ?
      {cardTemplateId:'test.schema',cardRouteKey:'local',cardSecret:'local-card',corpId:'corp'} : {})};
    const rule={name:'relay-card-'+platform,platform,environmentId:f.app.getStatus().environmentId,projectId:f.repo,
      driverId:'claude',chatIds:[chat],senderIds:['33'],approverIds:['33'],privacy:false,enabled:true,locale:'zh' as const};
    const {binding}=await f.call('im.save',{commandId:randomUUID(),binding:rule,credentials});
    const {id,revision,callbackPath}=binding;
    const token=randomUUID();
    const listener=await listenReceiver({database:':memory:',bindings:[{id,token,credentials:{platform,...credentials}}],fetch:imFetch});
    t.after(()=>listener.close());
    service=listener.url;
    await f.call('im.save',{commandId:randomUUID(),edit:{id,expectedRevision:revision},binding:rule,relay:{url:service,token}});
    const listing=()=>f.app.ctx.bots.repo.list('');
    const online=()=>waitFor(()=>listing().bindings[0]?.relay?.state==='online','已连接独立收件机');
    await online();
    const post=(req:Hook)=>callback(service,callbackPath,req);
    const start=async (id:string)=>{
      const offset=notifications.length;
      await post(hook(platform,id,'33'));
      const card=()=>notifications.slice(offset).find(n=>/outTrackId|button_interaction/.test(n.body));
      await waitFor(()=>!!card(),'收到真实出口的卡片字段');
      return card()!.body;
    };
    const first=await start('101');
    const choice=approvalHook(platform,first);
    await Promise.all([post(choice),post(choice)]);
    await waitFor(()=>listing().recent.some(a=>a.action==='approval' && a.state==='replied'),'在线卡片到达智能体');
    assert.deepEqual(f.claude.sessions[0]!.received,['write:ask-permission','respond:req-1-1:allow']);
    const second=await start('102');
    const app=f.app;
    await app.close();
    t.mock.method(app,'close',async()=>{});
    const late=approvalHook(platform,second,true);
    await post(late);
    await waitFor(()=>notifications.some(n=>n.body.includes('审批未生效')),'停机时明确告知未执行');
    await f.restart();
    await online();
    await post(late);
    await post(hook(platform,'103','33',undefined,''));
    await waitFor(()=>listing().recent.some(a=>a.direction==='in' && a.action==='status'),'恢复后回查通过');
    assert.deepEqual(f.claude.sessions[1]!.received,['write:ask-permission']);
    assert.equal(listing().recent.filter(a=>a.direction==='in' && a.action==='approval').length,1);
    assert.equal(listing().offline!.length,0);
    assert.equal(notifications.filter(n=>n.body.includes('审批未生效')).length,1);
  });
}
