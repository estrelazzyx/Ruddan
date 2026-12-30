/** Public callback contract on loopback. Only the temporary TLS server gets an HTTP client.
 * External deliveries always use synthetic replies. The machine trust store is untouched. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as upstream } from 'node:http';
import { createServer, request as https } from 'node:https';
import { directSetup, receiverProxy } from '../../apps/web/src/features/settings/bots/receiver-code.ts';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { waitFor } from '../../apps/server/test/helpers.ts';
import { listenReceiver } from '../../apps/server/src/im/relay/transport.ts';
import {
  discord, feishu, hook, sample, simulatedDelivery, slack, wecom,
} from '../../apps/server/src/im/platforms/loopback.test.fixture.ts';

const loopback='127.0.0.1';
const domain='hooks.example.test';
const origin='https://'+domain;
const poll='/api/im-receiver/';

// Exercise the generated method, path, target and Host with Node's HTTPS server.
// This checks the documented forwarding contract, without installing or configuring Caddy.
function install(routes,bot,address,relay=false) {
  const target=new URL(address);
  const example=relay ? receiverProxy(bot,origin).replaceAll('127.0.0.1:47910',target.host) :
    directSetup(bot,origin,address).config;
  assert.ok(example.startsWith(domain+' {') && example.includes('respond 404'));
  assert.doesNotMatch(example,/[*]|\/api\/rpc|\/rpc\b|handle_path/);
  const rules=[...example.matchAll(/@(events|poll) \{\n    path (\S+)\n    method ([A-Z ]+)\n    header !Upgrade\n  \}\n  handle @\1 \{\n    reverse_proxy ([\d.:]+)(?: \{\n      header_up Host ([\d.:]+)\n    \})?\n  \}/g)];
  assert.equal(rules.length,relay?2:1);
  for(const [,name,path,methods,backend,host] of rules) {
    assert.equal(path,name==='poll'?poll+bot.id:bot.callbackPath);
    assert.equal(methods,name==='events' && bot.platform==='wecom'?'GET POST':'POST');
    assert.equal(backend,target.host);
    assert.equal(host,relay?undefined:backend);
    routes.set(path,{target:address,methods:methods.split(' '),rewrite:!!host});
  }
}

async function gateway(t) {
  const dir=mkdtempSync(join(tmpdir(),'ruddan-im-tls-'));
  try {
    writeFileSync(join(dir,'openssl.cnf'),[
      '[req]','distinguished_name=dn','prompt=no','x509_extensions=web',
      '[dn]','CN='+domain,'[web]','subjectAltName=DNS:'+domain,
    ].join('\n')+'\n');
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config','openssl.cnf',
      '-keyout','key.pem','-out','cert.pem'],{cwd:dir,stdio:'pipe',timeout:10000});
    const cert=readFileSync(join(dir,'cert.pem'));
    const routes=new Map();
    const server=createServer({key:readFileSync(join(dir,'key.pem')),cert},(req,res)=>{
      const route=routes.get(req.url.split('?')[0]);
      if (!route || !route.methods.includes(req.method) || req.headers.upgrade || req.headers.host!==domain) {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      const u=new URL(route.target);
      assert.equal(u.hostname,loopback);
      // No rewrite of body, signatures, query or method. Only the local host requires a Host override.
      const next=upstream({host:loopback,port:u.port,path:req.url,method:req.method,
        headers:{...req.headers,host:route.rewrite ? u.host : domain,connection:'close'}},result=>{
        res.writeHead(result.statusCode,result.headers);
        result.pipe(res);
      });
      res.once('close',()=>next.destroy());
      next.on('error',()=>res.destroy());
      req.pipe(next);
    });
    await new Promise((ok,fail)=>server.once('error',fail).listen(0,loopback,ok));
    const port=server.address().port;
    t.after(()=>new Promise(ok=>{server.close(ok);server.closeAllConnections();}));
    const send=(path,{method='POST',headers={},body,signal,query}={})=>new Promise((ok,fail)=>{
      const q=query ? '?'+query.toString() : '';
      const client=https({host:loopback,port,servername:domain,ca:cert,method,path:path+q,signal,agent:false,
        headers:{'content-type':'application/json',...headers,host:domain}},res=>{
        const data=[];
        res.on('data',part=>data.push(part)).once('error',fail).once('end',()=>ok(
          new Response(res.statusCode===204 ? null : Buffer.concat(data),{status:res.statusCode,headers:res.headers})));
      });
      client.once('error',fail).end(body);
    });
    return {routes,send};
  } finally {rmSync(dir,{recursive:true,force:true});}
}

async function handshake(platform,post) {
  if (platform==='wecom') assert.equal(await post(wecom('企业 + / = & 123',true)),'企业 + / = & 123');
  if (platform==='feishu') assert.deepEqual(JSON.parse(await post(feishu({
    type:'url_verification',token:'verify',challenge:'hello',
  }))),{challenge:'hello'});
  if (platform==='slack') assert.deepEqual(JSON.parse(await post(slack({
    type:'url_verification',challenge:'hello',
  }))),{challenge:'hello'});
  if (platform==='discord') assert.deepEqual(JSON.parse(await post(discord({type:1}))),{type:1});
}

it('六平台接入 · HTTPS 直连与收件机握手、权限和原会话帮助，重复测试不运行智能体', async t=>{
  const {routes,send}=await gateway(t);
  const {imFetch,notifications}=simulatedDelivery();
  const host=await jobHost(t,{imFetch:async (input,init)=>{
    const url=new URL(String(input));
    return url.origin===origin ? send(url.pathname,init) : imFetch(input,init);
  }});
  const local=(await host.app.listen(0)).url;
  const bots=[];
  for (const [platform,{chat,credentials}] of Object.entries(sample)) {
    const {binding:b}=await host.call('im.save',{commandId:randomUUID(),credentials,binding:{
      name:'tls-'+platform,platform,environmentId:host.app.getStatus().environmentId,projectId:host.repo,
      driverId:'claude',senderIds:['33'],approverIds:[],chatIds:[chat],enabled:true,privacy:false,locale:'zh',
    }});
    bots.push({b,route:{id:b.id,token:randomUUID(),credentials:{platform,...credentials}}});
    install(routes,b,local);
  }
  const receiver=await listenReceiver({database:':memory:',bindings:bots.map(x=>x.route),fetch:imFetch});
  t.after(()=>receiver.close());
  const list=()=>host.app.ctx.bots.repo.list(local);
  const current=b=>list().bindings.find(x=>x.id===b.id);
  const first=bots[0].b;
  for(const path of ['/','/api/rpc','/rpc','/api/status',poll+first.id,first.callbackPath+'/']) {
    assert.equal((await send(path)).status,404);
  }
  const plain=routes.get(first.callbackPath);
  plain.rewrite=false;
  assert.equal((await send(first.callbackPath,hook(first.platform,'11','33'))).status,403);
  plain.rewrite=true;
  assert.equal((await send(first.callbackPath,{method:'GET'})).status,404);
  for (const {b,route} of bots) {
    await t.test(b.platform,async ()=>{
      const path=b.callbackPath;
      const post=async input=>{
        const reply=await send(path,input);
        assert.equal(reply.status,200);
        assert.equal(reply.headers.get('cache-control'),'no-store');
        return reply.text();
      };
      for(const relay of [false,true]) {
        if (relay) {
          install(routes,b,receiver.url,true);
          const params={id:b.id,expectedRevision:b.revision,relay:{url:origin,token:route.token}};
          assert.equal((await host.call('im.setupReceiver',{...params,action:'check'})).status,'ready');
          assert.equal((await host.call('im.setupReceiver',{...params,action:'connect',commandId:randomUUID()})).status,'saved');
          await waitFor(()=>current(b).relay?.state==='online','收件机上线');
        }
        assert.equal(current(b).lastReceivedAt,null,'更改入口后不能沿用旧入口的收件状态');
        assert.equal(current(b).lastDeliveredAt,null,'更改入口后不能沿用旧入口的投递状态');
        const n=notifications.length;
        await handshake(b.platform,post);
        await post(hook(b.platform,relay?'991':'990','77',undefined,undefined,true));
        assert.equal(current(b).lastReceivedAt,null);
        const event=relay?'993':'992';
        // Slack slash commands travel as signed form data, not JSON events.
        const request=b.platform==='slack' ? slack(new URLSearchParams({
          command:'/ruddan',text:'help',user_id:'33',channel_id:sample.slack.chat,trigger_id:event,
        })) : hook(b.platform,event,'33',undefined,undefined,true);
        await post(request);
        await post(request);
        await waitFor(()=>current(b).lastDeliveredAt!==null,'帮助回复被平台接受');
        assert.equal(notifications.length,n+1);
        assert.match(notifications[n].body,/ruddan run/);
        assert.doesNotMatch(notifications[n].body,/R-[A-F0-9]{10}/);
        assert.equal(host.claude.sessions.length,0);
        assert.equal(list().tasks.length,0);
      }
    });
  }
});
