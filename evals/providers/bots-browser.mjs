// FR-ORG-07/08 · 使用独立浏览器配置、临时仓库和本机回环。所有出站请求由测试记录。
import { it } from 'node:test';
import './bots-https.mjs';
import { publicCheck } from './bots-public.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listenReceiver } from '../../apps/server/src/im/relay/transport.ts';
import { askBinding } from '../../apps/server/src/im/relay/wizard.ts';
import { pendingBinding, managedConfig } from '../../apps/server/src/im/relay/local-config.ts';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const images = process.env.MARINA_BOT_IMAGES;
if (images) mkdirSync(images,{recursive:true});
const credentials = {secret:randomUUID(),botToken:'8765000:'+randomUUID(),botUsername:'Ruddan_test_bot'};
const submit = '.m-bots__editor button[type="submit"]:enabled';
const platforms = ['telegram','feishu','wecom','dingtalk','slack','discord'];
const choose = async (page, selector, value) => {
  await page.visible(selector);
  await page.evaluate((sel, key) => {
    const el = document.querySelector(sel);
    el.value = key;
    if (el.value !== key) throw new Error('Missing option');
    el.dispatchEvent(new Event('change', {bubbles:true}));
  },selector,value);
};

it('聊天机器人 · 接入六个平台，绑定具体版本、派活、成员审批和暂停回调', async t => {
  const deliveries = [];
  const diagnostics={calls:[],address:'',fail:false};
  const host = await jobHost(t, {staticDir, imFetch:async (url, init) => {
    const api='https://api.telegram.org/bot'+credentials.botToken+'/';
    if (String(url)===api+'getMe') {
      diagnostics.calls.push('getMe');
      return diagnostics.fail?new Response('dummy-private',{status:401}):
        Response.json({ok:true,result:{is_bot:true,id:8765000,username:credentials.botUsername}});
    }
    if (String(url)===api+'getWebhookInfo') {
      diagnostics.calls.push('getWebhookInfo');
      return Response.json({ok:true,result:{url:diagnostics.address,pending_update_count:0,last_error_message:'dummy-private'}});
    }
    assert.equal(String(url),api+'sendMessage');
    deliveries.push(JSON.parse(String(init?.body)));
    return Response.json({ok:true});
  }}, [], ['claude']);
  const {url} = await host.app.listen(0);
  const profile = join(host.dir,'browser');
  mkdirSync(profile);
  const browser = chrome(profile);
  let page;
  const snapshot = async name => {
    if (images && page) writeFileSync(join(images, name+'.png'),await page.screenshot());
  };
  const fit = async () => assert.deepEqual(await page.evaluate(() => ({
    active:document.querySelector('.m-indexed__panel:not([hidden])')?.id,
    overflow:document.documentElement.scrollWidth > innerWidth,
    visible:[...document.querySelectorAll('.m-indexed__panel')].filter(el=>[...el.children].some(c=>c.getClientRects().length)).length,
  })),{active:'panel-bots',overflow:false,visible:1});
  try {
    for (const width of [320,1280]) {
      page = await browser.page(url+'/#/settings',width < 640,{width,height:width===320?568:840});
      const number = width===320 ? 1 : 2;
      const start = deliveries.length;
      const select = platform => choose(page,'[data-bot-platform]',platform);
      if(width===1280) await choose(page,'.m-settings select:has(option[value="zh-CN"])','en');
      await page.click('[data-dest=bots]');
      await page.click('[data-bot-retention] summary');
      const retention=await page.evaluate(()=>document.querySelector('[data-bot-retention]').innerText);
      for(const term of (width===320 ? ['本机','无需 Ruddan 云中转','7 天','24 小时','代理','ruddan status','主机离线时无法收件或回复','手动改派'] :
        ['this host','without a Ruddan cloud relay','7 days','24 hours','proxy','ruddan status','offline host cannot receive','manual reassignment'])) assert.ok(retention.includes(term),term);
      assert.equal(deliveries.length,start);
      await page.evaluate(()=>document.querySelector('[data-bot-retention]').scrollIntoView({block:'center'}));
      await fit();
      await snapshot('bots-retention-'+width);
      await page.click('[data-bot-retention] summary');
      await page.click('[data-add-bot]');
      const schema = (await host.call('im.list',{})).platforms;
      assert.deepEqual(schema.map(item=>item.id).sort(),platforms.slice().sort());
      for (const item of schema) {
        await select(item.id);
        const fields = await page.evaluate(()=>[...document.querySelectorAll('[data-credential][type=password]')]
          .map(el=>[el.dataset.credential,el.required,el.value]));
        assert.deepEqual(fields,[...item.required.map(id=>[id,true,'']),...item.optional.map(id=>[id,false,''])]);
        await fit();
      }
      await select('telegram');
      await page.fill('[data-credential=secret]','throwaway');
      await page.click('[data-dest=providers]');
      await page.visible('#panel-providers:not([hidden]) h2');
      assert.equal(await page.evaluate(()=>!!document.querySelector('[data-credential]')),false);
      await page.click('[data-dest=bots]');
      await page.click('[data-add-bot]');
      await select('telegram');
      assert.equal(await page.evaluate(()=>document.querySelector('[data-credential=secret]').value),'');
      await page.fill('[data-bot-name]','Ruddan QA');
      await snapshot('bots-platform-'+width);
      if (width===320) await page.click('[data-bot-guided]');
      for (const [key,value] of Object.entries(credentials)) await page.fill('[data-credential='+key+']',value);
      await page.click(submit);
      await page.visible('[data-bot-project]');
      if (width===320) await page.visible('[data-bot-guided-summary]');
      await page.wait(()=>document.querySelector('[data-bot-project]')?.options.length>1,'已注册项目');
      await choose(page,'[data-bot-project]',host.repo);
      await page.click('.m-bots [data-model-picker]');
      await page.click('[data-model-tab=claude]');
      await page.click('[data-model-levels="claude-sonnet-5-6"]');
      await page.click('[data-effort=xhigh]');
      const selected='.m-bots [data-model-picker][data-model="claude-sonnet-5-6"][data-current-effort=xhigh]';
      await page.visible(selected);
      assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-private]').checked),true);
      await fit();
      await page.fill('[data-bot-chat]','123');
      await page.fill('[data-bot-senders]','17');
      await page.click('[data-bot-private]');
      await page.fill('[data-bot-approvers]','25');
      await page.evaluate(()=>document.querySelector('.m-bots__target').scrollIntoView({block:'start'}));
      await snapshot('bots-rules-'+width);
      await page.click(submit);
      if (width===320) {
        await page.visible('[data-receiver-quick]');
        assert.equal((await host.call('im.list',{})).bindings[0].relay,undefined);
        await startImage(t,page,'receiver-first-320');
        await page.click('[data-receiver-close]');
      }
      await page.visible('[data-bot-url]');
      await fit();
      const callback = await page.evaluate(()=>document.querySelector('[data-bot-url]').textContent);
      const summary = await host.call('im.list',{});
      assert.equal(summary.bindings.length,1);
      const bot = summary.bindings[0];
      assert.equal(bot.model,'claude-sonnet-5-6');
      assert.equal(bot.effort,'xhigh');
      assert.equal(bot.projectId,host.repo);
      assert.equal(callback,url+bot.callbackPath);
      assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-directory]')?.textContent),host.repo);
      assert.ok(await page.evaluate(()=>document.querySelector('.m-bots__connect')?.innerText.includes('/ruddan run')));
      for (const key of Object.values(credentials)) assert.ok(!JSON.stringify(summary).includes(key));
      const post = body => fetch(callback,{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':credentials.secret,
        'Content-Type':'application/json'},body:JSON.stringify(body)});
      const topic=width===320?{is_topic_message:true,message_thread_id:42}:{};
      const instructions=await page.evaluate(()=>document.querySelector('[data-bot-topic=telegram]')?.innerText);
      assert.match(instructions,width===320?/原话题/:/that topic/);
      await publicCheck({page,host,bot,post,topic,width,deliveries,fit,snapshot,diagnostics});
      const task = {update_id:101,message:{from:{id:17},chat:{id:123},...topic,text:'/ruddan run ask-permission'}};
      assert.equal((await post(task)).ok,true);
      const card = () => deliveries.slice(start).find(a=>a.reply_markup);
      await until(()=>!!card(),'获得模拟审批卡');
      assert.equal(card().message_thread_id,topic.message_thread_id);
      await page.visible('[data-bot-state=approval]');
      const data = card().reply_markup.inline_keyboard[0][0].callback_data;
      const ref=card().text.match(/\bR-[A-F0-9]{10}\b/)?.[0];
      assert.ok(ref && !data.includes(ref),'任务号独立于审批凭据');
      const thread = host.app.orchestrator.listThreads().find(a=>a.status==='waiting');
      assert.equal(thread?.model,'claude-sonnet-5-6');
      assert.equal(thread?.effort,'xhigh');
      const click = (update_id,id)=>post({update_id,callback_query:{id:'fake-'+update_id,from:{id},data,
        message:{from:{id:8765000},chat:{id:123},...topic}}});
      await click(102,17);
      await click(103,25);
      await click(103,25);
      const agent = host.claude.sessions[number-1];
      await until(()=>agent?.received.length===2,'同一审批只处理一次');
      assert.ok(host.events(thread.id).some(e=>e.type==='inbox.resolved' && e.by==='im:telegram:25'));
      agent.finishTurn();
      await until(()=>deliveries.slice(start).some(a=>a.text.includes('执行已结束')||a.text.includes('finished')),'回执');
      assert.deepEqual(agent.received,['write:ask-permission','respond:req-'+number+'-1:allow']);
      // 等真实的本机通知更新面板，不点击手动刷新，也不轮询主机。
      await page.visible('[data-bot-tasks] [data-bot-state=ready]');
      await until(()=>page.evaluate(code=>Array.from(document.querySelectorAll('[data-bot-task-ref]'))
        .some(el=>el.textContent===code),ref), '派活记录里的任务号');
      assert.ok(await page.evaluate(([ref,id])=>Array.from(document.querySelectorAll('[data-bot-activity]')).some(row=>
        row.querySelector('[data-bot-task-ref]')?.textContent===ref &&
        row.querySelector('a')?.hash==='#/threads/'+id+'?from=bots'),[ref,thread.id]));
      assert.equal(await page.evaluate(()=>document.querySelectorAll('[data-bot-tasks] > a').length),1);
      assert.equal(await page.evaluate(()=>document.querySelectorAll('[data-bot-activity] a').length),1);
      assert.equal(await page.evaluate(()=>document.querySelector('.m-bot-task__title').textContent),'ask-permission');
      await page.evaluate(()=>document.querySelector('[data-bot-tasks]').scrollIntoView({block:'center'}));
      await fit();
      await snapshot('bots-active-'+width);
      // 来源是本机设置。系统后退和页面上的返回都应留在原任务，不应退到通用对话列表。
      const original=await page.evaluate(()=>location.hash);
      const visit=async()=>{
        await page.click('[data-bot-tasks] > a');
        await until(()=>page.evaluate(id=>location.hash.split('?')[0]==='#/threads/'+id &&
          document.querySelector('.m-thread__title')?.textContent.includes('ask-permission'),thread.id),'进入机器人任务对话');
      };
      const returned=async()=>{
        await page.visible('[data-bot-details]');
        assert.equal(await page.evaluate(()=>location.hash),original);
        assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-details]')?.getAttribute('aria-expanded')),'true');
        assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-task-ref]')?.textContent),ref);
        await page.wait(()=>document.activeElement?.matches('[data-bot-tasks] a')===true,'返回后聚焦原任务');
        await fit();
      };
      await visit();
      await page.back();
      await returned();
      await visit();
      await page.click('.m-thread__head a[href="#/settings?panel=bots"]');
      await returned();
      await page.click('[data-bot-history] summary');
      await page.visible('[data-bot-event=sent]');
      assert.ok(await page.evaluate(()=>document.querySelectorAll('[data-bot-event]').length)>=4);
      await fit();
      await page.click('[data-bot-history] summary');
      await page.click('[data-bot-setup] summary');
      await page.visible('[data-bot-url]');
      assert.equal(await page.evaluate(()=>document.querySelector('.m-bots__connect')?.innerText.includes('ruddan status')),true);
      await page.click('[data-bot-setup] summary');
      await page.click('[data-bot-reload]');
      await page.visible('[data-bot-tasks] [data-bot-state=ready]');
      await host.call('settings.update',{patch:{notifications:{privacyMode:true}}});
      await page.visible('[data-bot-policy=private] a[href="#/settings/notifications"]');
      await page.click('[data-bot-setup] summary');
      await page.visible('[data-bot-url]');
      assert.equal(await page.evaluate(()=>document.querySelector('.m-bots__connect')?.innerText.includes('ruddan status')),false);
      await host.call('settings.update',{patch:{notifications:{privacyMode:false}}});
      await page.wait(()=>!document.querySelector('[data-bot-policy]'),'主机隐私限制已更新');
      await page.click('[data-bot-edit]');
      await page.visible('[data-bot-step="0"]');
      assert.equal(await page.evaluate(()=>!!document.querySelector('[data-credential]')),false);
      await page.click(submit);
      await page.visible(selected);
      await page.click('.m-bots__editor .m-bots__head button');
      await page.click('[data-bot-toggle]');
      await page.visible('[data-bot-enabled=false]');
      assert.equal((await post({...task,update_id:110})).status,404);
      await page.click('[data-bot-toggle]');
      await page.visible('[data-bot-enabled=true]');
      assert.equal((await host.call('im.list',{})).bindings[0].effort,'xhigh');
      await page.visible('[data-bot-details][aria-expanded=true]');
      await page.evaluate(()=>{window.confirm=()=>true;});
      await page.click('[data-bot-remove]');
      await page.wait(()=>!document.querySelector('[data-bot-id]'),'删除连接');
      assert.equal((await post(task)).status,404);
      assert.equal(host.claude.sessions.length,number);
      assert.equal(host.app.orchestrator.listThreads().length,number);
      for (const item of deliveries.slice(start)) assert.equal(item.message_thread_id,topic.message_thread_id);
      const delivered=deliveries.length;
      await host.call('im.save',{commandId:randomUUID(),credentials:{secret:randomUUID(),botToken:randomUUID()},binding:{
        platform:'slack',environmentId:host.app.getStatus().environmentId,name:'Slack QA',driverId:'claude',projectId:host.repo,
        chatIds:['C01'],senderIds:['U01'],approverIds:[],locale:'zh',privacy:false,enabled:false,
      }});
      await page.click('[data-bot-details][aria-expanded=false]');
      await page.visible('[data-bot-topic=slack]');
      const help=await page.evaluate(()=>document.querySelector('[data-bot-topic=slack]').innerText);
      assert.match(help,width===320?/提及机器人.*ruddan run.*原讨论串/:/mention the bot.*ruddan run.*that thread/);
      await page.evaluate(()=>document.querySelector('[data-bot-topic=slack]').scrollIntoView({block:'center'}));
      await fit();
      await snapshot('bots-slack-'+width);
      await page.click('[data-bot-remove]');
      await page.wait(()=>!document.querySelector('[data-bot-id]'),'清理临时 Slack 绑定');
      assert.equal(deliveries.length,delivered);
    }
  } catch (err) {
    await snapshot('bots-probe');
    throw err;
  } finally { await browser.close(); }
});

it('FR-ORG-13 · 过期的机器人回执在旧标签实点后不再发送，页面主动移除失效入口',async t=>{
  let calls=0;
  const f=await jobHost(t,{staticDir,imFetch:async url=>{
    assert.equal(String(url),'https://api.telegram.org/bot'+credentials.botToken+'/sendMessage');
    calls++;
    return Response.json({ok:false});
  }});
  const {url}=await f.app.listen(0);
  const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials,binding:{
    platform:'telegram',environmentId:f.app.getStatus().environmentId,name:'试用机器人',driverId:'claude',
    chatIds:['123'],senderIds:['17'],approverIds:[],locale:'zh',privacy:true,enabled:true,projectId:f.repo,
  }});
  const result=await fetch(url+binding.callbackPath,{method:'POST',
    headers:{'X-Telegram-Bot-Api-Secret-Token':credentials.secret,'Content-Type':'application/json'},
    body:JSON.stringify({update_id:1001,message:{from:{id:17},chat:{id:123},text:'ruddan help'}})});
  assert.equal(result.status,200);
  const failed=()=>f.app.ctx.bots.repo.list('').recent.find(item=>item.canRetry);
  await until(()=>!!failed(),'本机记录模拟投递失败');
  const first=failed();
  const profile=join(f.dir,'old-tab');
  mkdirSync(profile);
  const browser=chrome(profile);
  try {
    const page=await browser.page(url+'/#/settings?panel=bots',true,{width:375,height:667});
    await page.click('[data-bot-details][aria-expanded=false]');
    await page.click('[data-bot-history] summary');
    await page.visible('[data-bot-retry]');
    await page.evaluate(()=>{window.confirm=()=>true;});
    // 只推进临时主机的时钟，不刷新旧标签。
    t.mock.method(f.app.orchestrator,'now',()=>first.at+7*24*3600_000+1);
    await page.click('[data-bot-retry]');
    await page.wait(()=>document.querySelector('.m-bots [role=alert]')?.textContent.includes('未重发') &&
      !document.querySelector('[data-bot-history]'),'收到过期提示并刷新列表');
    assert.equal(calls,1);
    assert.equal(f.claude.sessions.length,0);
    assert.equal((await f.call('im.list',{})).recent.length,0);
    await page.evaluate(()=>document.querySelector('.m-bots [role=alert]').scrollIntoView({block:'center'}));
    if(images) writeFileSync(join(images,'bots-expired.png'),await page.screenshot());
  } finally {await browser.close();}
});

const startImage = async (t, page, name) => {
  if (images) {
    mkdirSync(images,{recursive:true});
    writeFileSync(join(images,name+'.png'), await page.screenshot());
  }
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name);
};

it('FR-ORG-08 · 钉钉四项成组、企微应用凭据、审批卡片和文字切换不发测试消息', async t=>{
  let sent=0;
  const f=await jobHost(t,{staticDir,imFetch:async()=>{sent++;throw new Error('Unexpected delivery');}});
  const {url}=await f.app.listen(0);
  const profile=join(f.dir,'cards');
  mkdirSync(profile);
  const browser=chrome(profile);
  const ruleTable=[
    {platform:'dingtalk',credentials:{appKey:'test-key',appSecret:'test-app-secret',robotCode:'mock-robot'},
      fields:{cardTemplateId:'template-id',cardRouteKey:'mock-route',cardSecret:'dedicated-test-only',corpId:'owner-id'},chat:'user:017'},
    {platform:'wecom',credentials:{corpId:'owner-id',corpSecret:'private-test',agentId:'4321',token:'mock-token',encodingAesKey:'A'.repeat(43)},chat:'017'},
  ];
  try {
    for (const row of ruleTable) {
      const phone=row.platform==='dingtalk';
      const width=phone?320:1280;
      const page=await browser.page(url+'/#/settings',phone,{width,height:phone?568:840});
      if(!phone) await choose(page,'.m-settings select:has(option[value="zh-CN"])','en');
      await page.fill('[data-find-settings]',phone?'钉钉卡片':'approval cards');
      await page.click('[data-go-setting$="panel=bots"]');
      await page.click('[data-add-bot]');
      await choose(page,'[data-bot-platform]',row.platform);
      for(const [key,value] of Object.entries(row.credentials)) await page.fill('[data-credential='+key+']',value);
      if(row.fields) {
        await page.visible(submit);
        await page.click('[data-card-credentials] summary');
        await page.fill('[data-credential=cardTemplateId]',row.fields.cardTemplateId);
        await page.visible('[data-card-incomplete]');
        assert.equal(await page.evaluate(s=>!!document.querySelector(s),submit),false);
        await page.click('[data-card-credentials] summary');
        await page.visible('[data-card-incomplete]');
        await startImage(t,page,'bots-card-incomplete');
        await page.click('[data-card-credentials] summary');
        for(const [key,value] of Object.entries(row.fields).slice(1)) await page.fill('[data-credential='+key+']',value);
        await page.wait(()=>!document.querySelector('[data-card-incomplete]'),'资料齐全');
      }
      await page.click(submit);
      await page.wait(()=>document.querySelector('[data-bot-project]')?.options.length>1,'项目可选');
      await choose(page,'[data-bot-project]',f.repo);
      await page.fill('[data-bot-chat]',row.chat);
      await page.fill('[data-bot-senders]','017');
      assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-cards]')===null),true);
      await page.click('[data-bot-private]');
      await page.fill('[data-bot-approvers]','017');
      await page.visible('[data-bot-cards]:checked');
      await page.evaluate(()=>document.querySelector('[data-bot-cards]').scrollIntoView({block:'center'}));
      await startImage(t,page,'bots-cards-'+row.platform);
      await page.click('[data-bot-cards]');
      await page.click(submit);
      await page.visible('[data-approval-route=text]');
      const first=(await f.call('im.list',{})).bindings[0];
      assert.equal(first.approvalCards,false);
      assert.equal(first.cardReady,true);
      await page.click('[data-bot-toggle]');
      await page.visible('[data-bot-enabled=false]');
      await page.click('[data-bot-toggle]');
      await page.visible('[data-bot-enabled=true]');
      await page.click('[data-bot-edit]');
      await page.visible('[data-bot-replace]:not(:checked)');
      assert.equal(await page.evaluate(()=>!!document.querySelector('[data-credential]')),false);
      await page.click(submit);
      await page.visible('[data-bot-cards]:not(:checked)');
      await page.click('[data-bot-cards]');
      await page.click(submit);
      await page.visible('[data-approval-route=card]');
      await page.visible('[data-card-setup='+row.platform+']');
      const listing=await f.call('im.list',{});
      assert.equal(listing.bindings[0].approvalCards,true);
      const visible=JSON.stringify(listing)+await page.evaluate(()=>document.body.innerText);
      for(const value of [...Object.values(row.credentials),...Object.values(row.fields||{})]) {
        if(value.length>=8) assert.ok(!visible.includes(value));
      }
      await page.evaluate(()=>{window.confirm=()=>true;});
      await page.click('[data-bot-remove]');
      await page.wait(()=>!document.querySelector('[data-bot-id]'),'临时配置已清理');
    }
    assert.equal(sent,0);
  } finally {await browser.close();}
});

it('FR-ORG-15 · 主机关闭时收件，重开只显示摘要，本机核对、丢弃和双窗口只启动一次', async t=>{
  const token='ui-qa-'+randomUUID();
  const secret={secret:'ui-'+randomUUID(),botToken:'12345:'+randomUUID()};
  const replies=[];
  const fake=async (input,init)=>{
    assert.equal(new URL(String(input)).hostname,'api.telegram.org');
    replies.push(JSON.parse(String(init?.body)));
    return Response.json({ok:true});
  };
  let relayUrl='';
  const f=await jobHost(t,{staticDir,imFetch:async(input,init)=>{
    const target=new URL(String(input));
    if (target.hostname==='127.0.0.1' && target.origin===relayUrl){
      assert.ok(target.pathname.startsWith('/api/im-receiver/'));
      assert.equal(init.redirect,'error');
      return fetch(input,init);
    }
    return fake(input,init);
  }});
  const {instance}=await f.call('provider.saveInstance',{config:{
    label:'专用账号 · 离线验收',driverId:'claude',program:process.execPath,dataDir:null,args:[],env:{},maxConcurrentTurns:1,
  }});
  const first=await f.call('im.save',{commandId:randomUUID(),credentials:secret,binding:{
    providerInstanceId:instance.id,name:'临时收件',platform:'telegram',projectId:f.repo,environmentId:f.app.getStatus().environmentId,
    driverId:'claude',chatIds:['-12'],senderIds:['17'],approverIds:['25'],privacy:true,enabled:true,locale:'zh',
  }});
  const id=first.binding.id;
  const receiver=await listenReceiver({database:join(f.dir,'bot-qa-receiver.db'),waitMs:750,
    bindings:[{id,token,credentials:{platform:'telegram',...secret}}],fetch:fake});
  relayUrl=receiver.url;
  t.after(async()=>await receiver.close());
  const list=()=>f.app.ctx.bots.repo.list('');
  const openBrowser=name=>{
    const profile=join(f.dir,name);
    mkdirSync(profile);
    return chrome(profile);
  };
  const clearInput=async (p, selector, value)=>{
    await p.evaluate(s=>document.querySelector(s).select(),selector);
    await p.fill(selector,value);
  };
  const useRelay='[data-bot-remote]';
  const address='[data-bot-remote-url]';
  const auth='[data-bot-remote-token]';
  const online='[data-receiver-state=online]';
  let browser=openBrowser('setup');
  try {
    const host=await f.app.listen(0);
    const page=await browser.page(host.url+'/#/settings?panel=bots',true,{width:320,height:568});
    await page.click('[data-bot-edit]');
    await page.click(useRelay);
    await page.visible('[data-bot-setup-id]');
    assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-setup-id]').textContent),id);
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.bindingText=text;}}}));
    await page.click('[data-copy-binding]');
    assert.equal(await page.evaluate(()=>window.bindingText),id);
    await page.fill(address,relayUrl+'/bad');
    await page.fill(auth,'too-short');
    await page.visible(address+'[aria-invalid=true]');
    await page.visible(auth+'[aria-invalid=true]');
    assert.equal(await page.evaluate(s=>!!document.querySelector(s),submit),false);
    await clearInput(page,address,relayUrl);
    await clearInput(page,auth,token);
    await page.visible(submit);
    await page.evaluate(s=>document.querySelector(s).scrollIntoView({block:'center'}),address);
    await startImage(t,page,'bots-offline-config');
    await page.click(submit);
    await page.visible('[data-bot-receiver-summary]');
    await page.click(submit);
    await page.visible(online);
    await page.visible('[data-bot-bind-key]');
    const callback=relayUrl+first.binding.callbackPath;
    assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-url]').textContent),callback);
    assert.equal(await page.evaluate(()=>document.querySelector('[data-bot-bind-key]').textContent),id);
    await page.click('[data-bot-edit]');
    await page.visible('[data-bot-remote]:checked');
    assert.equal(await page.evaluate(s=>!!document.querySelector(s),auth),false);
    await page.click('[data-bot-remote-replace]');
    assert.equal(await page.evaluate(s=>document.querySelector(s).value,auth),'');
    await page.fill(auth,'temporary-not-saved');
    await page.click('[data-bot-remote-replace]');
    await page.click(submit);
    await page.click(submit);
    await page.visible(online);
    assert.equal(list().bindings[0].relay.url,relayUrl);
    for(const value of [token,...Object.values(secret)]) {
      assert.ok(!JSON.stringify(list()).includes(value));
      assert.ok(!await page.evaluate(v=>JSON.stringify([document.body.innerText,localStorage,sessionStorage]).includes(v),value));
    }
    await browser.close();
    browser=null;
    const closed=f.app;
    await closed.close();
    t.mock.method(closed,'close',async()=>{});
    const post=async (n,text,actor=17)=>{
      const response=await fetch(callback,{method:'POST',redirect:'error',
        headers:{'X-Telegram-Bot-Api-Secret-Token':secret.secret,'content-type':'application/json',connection:'close'},
        body:JSON.stringify({update_id:n,message:{chat:{id:-12,type:'supergroup'},message_id:n,
          is_topic_message:true,message_thread_id:33,from:{id:actor},text:'ruddan '+text}})});
      await response.text();
      assert.equal(response.status,200);
    };
    const body='review-only <strong>原文</strong> '+randomUUID();
    await post(100,'run '+body);
    await post(100,'run '+body);
    await post(101,'run discard-only');
    await post(102,'run ignored',55);
    assert.equal(f.claude.sessions.length,0);
    await f.restart();
    await until(()=>list().offline.length===2 && list().bindings[0].relay.state==='online','重连两项待确认');
    const newHost=await f.app.listen(0);
    assert.equal(f.app.orchestrator.listThreads().length,0);
    assert.equal(JSON.stringify(list()).includes(body),false);
    assert.equal(JSON.stringify(replies).includes(body),false);
    browser=openBrowser('review');
    const dest=newHost.url+'/#/settings?panel=bots';
    const phone=await browser.page(dest,true,{width:375,height:667});
    const desktop=await browser.page(dest,false,{width:1280,height:820});
    const review='[data-offline-review]';
    const prompt='[data-bot-prompt]';
    for(const p of [phone,desktop]){
      await p.visible('[data-bot-offline]');
      assert.deepEqual(await p.evaluate(v=>[document.querySelectorAll('[data-offline-item]').length,
        document.body.innerText.includes(v),!!document.querySelector('[data-offline-start]')],body),[2,false,false]);
      await p.click(review);
      await p.visible(prompt);
      await p.visible('[data-offline-account]');
      assert.equal(await p.evaluate(()=>document.querySelector('[data-offline-account]').textContent),instance.label);
      assert.deepEqual(await p.evaluate(s=>{
        const el=document.querySelector(s);
        return [el.textContent,el.childElementCount,el.parentNode.innerText.includes('33')];
      },prompt),[body,0,true]);
      await p.evaluate(s=>document.querySelector(s).scrollIntoView({block:'center'}),prompt);
      await startImage(t,p,'bots-review-'+(p===phone?375:1280));
    }
    assert.equal(f.claude.sessions.length,0);
    await desktop.click('[data-offline-start]');
    await phone.wait(()=>document.querySelectorAll('[data-offline-item]').length===1 &&
      !document.querySelector('[data-bot-inspect]'),'另一台窗口撤销过期的确认');
    await until(()=>f.claude.sessions.length===1 && f.claude.sessions[0].received.length===1,'人工确认仅一次');
    assert.deepEqual(f.claude.sessions[0].received,['write:'+body]);
    assert.equal(f.app.orchestrator.listThreads()[0].mode,'supervised');
    const provider=f.app.orchestrator.listThreads()[0].provider;
    assert.equal(provider.instanceId,instance.id);
    assert.equal(provider.label,instance.label);
    await phone.click(review);
    await phone.visible(prompt);
    assert.equal(await phone.evaluate(s=>document.querySelector(s).textContent,prompt),'discard-only');
    await phone.visible('[data-offline-account]');
    const discarded=()=>replies.filter(row=>row.text?.includes('已丢弃'));
    await phone.evaluate(()=>{window.confirm=msg=>{window.discardCancelled=msg; return false;};});
    // 两个窗口收到列表变化时暂缓回读。已打开的待办仍能进入确认，取消不会产生任何写入。
    const repo=f.app.ctx.bots.repo;
    const original=repo.list.bind(repo);
    const gate=Promise.withResolvers();
    let reads=0;
    const delayed=t.mock.method(repo,'list',url=>{
      const value=original(url);
      if(!url)return value;
      reads++;
      return gate.promise.then(()=>value);
    });
    try {
      repo.changed();
      await until(()=>reads>=2,'双窗口收到后台刷新');
      await phone.click('[data-offline-discard]');
      await phone.wait(()=>window.discardCancelled && !!document.querySelector('[data-bot-inspect]'),'取消丢弃仍保留核对页');
    } finally { delayed.mock.restore();gate.resolve(); }
    assert.match(await phone.evaluate(()=>window.discardCancelled),/原会话.*不含任务内容/);
    assert.equal(discarded().length,0);
    assert.equal(list().offline.length,1);
    await phone.evaluate(()=>{window.confirm=()=>{window.discardAccepted=true; return true;};});
    await phone.click('[data-offline-discard]');
    await phone.wait(()=>window.discardAccepted && !document.querySelector('[data-bot-offline]'),'本机确认后移除已丢弃项');
    assert.equal(list().offline.length,0);
    await desktop.wait(()=>!document.querySelector('[data-bot-offline]'),'双窗同步已丢弃');
    await until(()=>discarded().length===1,'只在原话题发送一条未启动回执');
    assert.equal(String(discarded()[0].chat_id),'-12');
    assert.equal(discarded()[0].message_thread_id,33);
    assert.match(discarded()[0].text,/未启动/);
    assert.doesNotMatch(JSON.stringify(replies),/discard-only|review-only|专用账号|Q-|R-[A-F0-9]{10}/);
    assert.equal(f.claude.sessions.length,1);
    assert.equal(list().offline.length,0);
    await desktop.click('[data-bot-edit]');
    await desktop.click(useRelay);
    await desktop.click(submit);
    await desktop.click(submit);
    await desktop.visible('[data-bot-url]');
    assert.equal(await desktop.evaluate(()=>document.querySelector('[data-bot-url]').textContent),
      newHost.url+first.binding.callbackPath);
    assert.equal(list().bindings[0].relay,undefined);
    assert.equal(f.claude.sessions.length,1);
  } finally {if(browser)await browser.close();}
});

it('收件机快速接入 · 首次接入、跨窗口继续、换地址、检查、取消与明确切换',async t=>{
  const credentials={secret:'fake-'+randomUUID(),botToken:'993:'+randomUUID(),botUsername:'qa_test_bot'};
  let url='';
  let sent=0,checks=0;
  const extra=new Set();
  const f=await jobHost(t,{staticDir,imFetch:async(input,init)=>{
    const origin=new URL(String(input)).origin;
    if (origin!==url && !extra.has(origin)) {sent++;throw new Error('测试只允许临时收件机');}
    const auth=new Headers(init.headers).get('authorization');
    if (auth.startsWith('Ruddan-Check ')) {
      checks++;
      assert.equal(init.body,undefined);
      assert.equal(init.redirect,'error');
    }
    return fetch(input,init);
  }});
  const {binding}=await f.call('im.save',{commandId:randomUUID(),credentials,binding:{
    name:'通知与审批',platform:'telegram',projectId:f.repo,environmentId:f.app.getStatus().environmentId,
    driverId:'claude',chatIds:['-12'],senderIds:['17'],approverIds:[],privacy:true,enabled:true,locale:'zh',
  }});
  const get=()=>f.app.ctx.bots.repo.list('').bindings[0];
  const root=join(f.dir,'private');
  const current=()=>managedConfig(root).bindings;
  const browser=chrome(f.dir);
  const host=await f.app.listen(0);
  const address='[data-receiver-address]';
  const ready='[data-receiver-ready]';
  const confirm='[data-receiver-connect]';
  const check='[data-receiver-check]';
  const set=async(p,s,value)=>{
    await p.visible(s);
    await p.evaluate(selector=>document.querySelector(selector).select(),s);
    await p.fill(s,value);
  };
  const focus=async(p,s)=>p.evaluate(selector=>document.querySelector(selector).scrollIntoView({block:'center'}),s);
  const open=async(width)=>{
    const p=await browser.page(host.url+'/#/settings?panel=bots',width<600,{width,height:width<600?640:850});
    await p.click('[data-bot-details]');
    await p.click('[data-receiver-open]');
    await p.visible('[data-receiver-quick]');
    await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__quick=text;}}}));
    return p;
  };
  try {
    const phone=await open(320);
    assert.equal(await phone.evaluate(()=>!!document.querySelector('[data-bot-url]')?.getClientRects().length),false);
    await phone.click('[data-receiver-copy]');
    await phone.visible('[data-receiver-copied]');
    const code=await phone.evaluate(()=>window.__quick);
    assert.ok(typeof code==='string' && code.startsWith('rd1.telegram.'+binding.id+'.1.'));
    await phone.click('[data-receiver-copy]');
    assert.ok(await phone.evaluate(c=>window.__quick===c,code));
    const checkDisplay=async p=>assert.equal(await p.evaluate(values=>{
      const records=JSON.stringify([localStorage,sessionStorage,location.href,document.body.innerText]);
      return values.some(x=>records.includes(x));
    },[code,code.split('.').at(-1),...Object.values(credentials)]),false);
    await checkDisplay(phone);
    await startImage(t,phone,'receiver-code-320');
    const answers=[code,credentials.secret,credentials.botToken,credentials.botUsername];
    const route=await askBinding({ask:async()=>{assert.ok(answers.length);return answers.shift();},show:()=>{}},[]);
    assert.equal(answers.length,0);
    const receiver=await listenReceiver({database:join(f.dir,'quick-receiver.db'),bindings:[route],
      beforeRegister:pendingBinding(root,47910,route,()=>{}),fetch:async()=>{sent++;throw new Error('不得向外发送');}});
    t.after(()=>receiver.close());
    url=receiver.url;
    await set(phone,address,'https://receiver.example.net/api/im/');
    await phone.visible(address+'[aria-invalid=true]');
    await phone.visible(check+':disabled');
    await set(phone,address,'https://receiver.example.net');
    await phone.click('[data-receiver-quick] summary');
    await phone.click('[data-copy-proxy]');
    const sample=await phone.evaluate(()=>window.__quick);
    assert.ok(sample.includes('/api/im/'+binding.id) && sample.includes('/api/im-receiver/'+binding.id));
    assert.ok(!sample.includes(route.token) && !sample.includes('*'));
    await focus(phone,'[data-receiver-proxy]');
    await startImage(t,phone,'receiver-proxy-320');
    await set(phone,address,url);
    await phone.visible('[data-receiver-local]');
    await phone.click(check);
    await phone.visible(ready);
    await phone.visible(confirm);
    await startImage(t,phone,'receiver-ready-320');
    assert.equal(current().length,0);
    assert.equal(get().revision,binding.revision);
    await set(phone,address,url+'/wrong');
    assert.equal(await phone.evaluate(s=>!!document.querySelector(s),confirm),false);
    await phone.click('[data-receiver-close]');
    assert.equal(current().length,0);
    await checkDisplay(phone);

    const desktop=await open(1280);
    await desktop.click('[data-receiver-existing]');
    const input='[data-receiver-import]';
    await set(desktop,input,'rd1.invalid');
    await desktop.visible(input+'[aria-invalid=true]');
    await set(desktop,input,code);
    await set(desktop,address,url);
    await desktop.click(check);
    await desktop.visible(ready);
    await focus(desktop,ready);
    await startImage(t,desktop,'receiver-confirm-1280');
    assert.equal(current().length,0);
    await checkDisplay(desktop);
    await desktop.click(confirm);
    await desktop.visible('[data-receiver-state=online]');
    await desktop.visible(check);
    await desktop.click(check);
    await desktop.visible(ready);
    await desktop.visible('[data-bot-url]');
    await focus(desktop,check);
    await startImage(t,desktop,'receiver-connected-1280');
    assert.equal(current().length,1);
    assert.equal(get().relay.url,url);
    assert.equal(await desktop.evaluate(()=>document.querySelector('[data-bot-url]').textContent),url+binding.callbackPath);
    assert.equal(checks,8);
    assert.equal(sent,0);
    assert.equal(f.claude.sessions.length,0);
    await checkDisplay(desktop);

    // 换机继续使用原项目和账号。升级前的“检查”只核对已保存的地址，不能作为换机确认。
    const move='[data-receiver-move]';
    await desktop.click(move);
    await desktop.visible('[data-receiver-source]');
    assert.equal(await desktop.evaluate(s=>!!document.querySelector(s),confirm),false);
    await desktop.click('[data-receiver-close]');
    await phone.visible(move);
    await phone.click(move);
    await phone.click('[data-receiver-copy]');
    await phone.visible('[data-receiver-copied]');
    const moved=await phone.evaluate(()=>window.__quick);
    assert.ok(moved!==code && moved.startsWith('rd1.telegram.'+binding.id+'.1.'));
    const makeCandidate=async(text,folder)=>{
      const steps=[text,credentials.secret,credentials.botToken,credentials.botUsername];
      const next=await askBinding({ask:async()=>{assert.ok(steps.length);return steps.shift();},show:()=>{}},[]);
      const dest=join(f.dir,folder);
      const instance=await listenReceiver({database:join(f.dir,folder+'.db'),bindings:[next],
        beforeRegister:pendingBinding(dest,47910,next,()=>{}),fetch:async()=>{sent++;throw new Error('不得向外发送');}});
      extra.add(instance.url);
      let closed=false;
      const close=async()=>{if(!closed){closed=true;await instance.close();}};
      t.after(close);
      return {url:instance.url,stored:()=>managedConfig(dest).bindings.length,close};
    };
    const newer=await makeCandidate(moved,'replacement');
    await set(phone,address,url);
    await phone.click(check);
    await phone.visible('[data-receiver-issue=useNewCode]');
    assert.equal(get().relay.url,url);
    await set(phone,address,newer.url);
    await phone.click(check);
    await phone.visible(ready);
    await phone.visible(confirm+':enabled');
    assert.deepEqual(await phone.evaluate(()=>[document.querySelector('[data-receiver-previous]').textContent,
      document.querySelector('[data-receiver-ready] code:last-of-type').textContent]),[url,newer.url+binding.callbackPath]);
    assert.equal(get().relay.url,url);
    assert.equal(newer.stored(),0);
    await focus(phone,ready);
    await startImage(t,phone,'receiver-move-320');
    await phone.click(confirm);
    await until(()=>get().relay.url===newer.url && get().relay.state==='online','新机接管');
    await phone.visible(move);
    assert.equal(newer.stored(),1);
    assert.equal(current().length,1);
    await checkDisplay(phone);

    // 原机彻底离线时必须显式核实，修改地址或再次检查均使原确认失效。
    await newer.close();
    await until(()=>get().relay.state==='offline','原机停止');
    await desktop.visible('[data-receiver-state=offline]');
    // 另一个窗口保存新版本后，旧窗口不能残留上一版的按钮或接入资料。
    const unique=async(p,origin)=>{
      await until(()=>p.evaluate(url=>document.querySelector('[data-bot-url]')?.textContent===url,origin+binding.callbackPath),'核对接入地址');
      assert.deepEqual(await p.evaluate(()=>['[data-receiver-move]','[data-receiver-check]','[data-bot-url]']
        .map(s=>document.querySelectorAll(s).length)),[1,1,1]);
    };
    await unique(desktop,newer.url);
    await desktop.click(move);
    await desktop.click('[data-receiver-copy]');
    await desktop.visible('[data-receiver-copied]');
    const finalCode=await desktop.evaluate(()=>window.__quick);
    const next=await makeCandidate(finalCode,'recovery');
    await set(desktop,address,next.url);
    await desktop.click(check);
    const disabled='[data-receiver-source-disabled]';
    await desktop.visible(disabled);
    await desktop.visible(confirm+':disabled');
    await desktop.click(disabled);
    await desktop.visible(confirm+':enabled');
    await desktop.click(check);
    await desktop.visible(disabled+':not(:checked)');
    await desktop.visible(confirm+':disabled');
    await focus(desktop,ready);
    await startImage(t,desktop,'receiver-recovery-1280');
    assert.equal(get().relay.url,newer.url);
    assert.equal(next.stored(),0);
    await desktop.click(disabled);
    await desktop.click(confirm);
    await until(()=>get().relay.url===next.url && get().relay.state==='online','显式恢复到新机');
    assert.equal(next.stored(),1);
    assert.equal(sent,0);
    assert.equal(f.claude.sessions.length,0);
    for (const p of [phone,desktop]) {
      await p.visible(move);
      await unique(p,next.url);
      assert.equal(await p.evaluate(values=>{
        const records=JSON.stringify([localStorage,sessionStorage,location.href,document.body.innerText]);
        return values.some(x=>records.includes(x));
      },[moved,finalCode,moved.split('.').at(-1),finalCode.split('.').at(-1)]),false);
    }
  } finally {await browser.close();}
});
