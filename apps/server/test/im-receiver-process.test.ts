/** 可部署入口也要通过独立进程往返。进程内的出站 fetch 已整体替换，无法发送到真实平台。 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

const main=fileURLToPath(new URL('../src/im/relay/main.ts', import.meta.url));
async function freePort() {
  const temporary=createServer();
  await new Promise<void>((resolve,reject)=>temporary.once('error',reject).listen(0,'127.0.0.1',resolve));
  const endpoint=temporary.address();
  await new Promise<void>(resolve=>temporary.close(()=>resolve()));
  assert.ok(endpoint && typeof endpoint==='object');
  return endpoint.port;
}

async function boot(path:string,output:string) {
  const mock=String.raw
    `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch=async (url,init)=>{
      if(new URL(String(url)).hostname!=='api.telegram.org') throw new Error('意外请求');
      appendFileSync(process.env.TEST_RECEIVER_FILE,JSON.parse(init.body).text+'\n');
      return Response.json({ok:true});
    };
  `;
  const proc=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),main,path],{
    env:{...process.env,TEST_RECEIVER_FILE:output},stdio:['ignore','pipe','pipe'],
  });
  let log='';
  proc.stdout.on('data',part=>{log+=part;});
  proc.stderr.on('data',part=>{log+=part;});
  const done=new Promise<void>(resolve=>proc.once('close',()=>resolve()));
  const stop=async()=>{
    if (proc.exitCode===null && proc.signalCode===null) proc.kill('SIGTERM');
    await done;
  };
  try {
    await waitFor(()=>log.includes('就绪') || proc.exitCode!==null,'实际收件机进程启动',10_000);
    assert.match(log,/就绪/);
    return stop;
  } catch (error) { await stop();throw error; }
}

it('收件机 · 独立 CLI 校验配置、执行主机关停、收件进程重启、同一回调恢复后只启动一次', async t=>{
  const port=await freePort();
  const url='http://127.0.0.1:'+port;
  const host=await jobHost(t,{imFetch:async(input,init)=>{
    const target=new URL(String(input));
    if (target.origin===url) return fetch(input,init);
    assert.equal(target.host,'api.telegram.org');
    return Response.json({ok:true});
  }});
  const credentials={secret:randomUUID(),botToken:'123:'+randomUUID()};
  const rule={name:'临时主机',platform:'telegram' as const,projectId:host.repo,environmentId:host.app.getStatus().environmentId,
    driverId:'claude',chatIds:['11'],senderIds:['22'],approverIds:[],enabled:true,privacy:false,locale:'zh' as const};
  const direct=await host.call('im.save',{commandId:randomUUID(),binding:rule,credentials});
  const id=direct.binding.id;
  const path=join(host.dir,'receiver.json');
  const output=join(host.dir,'mock-output');
  const directory=join(host.dir,'.ruddan-receiver');
  const state=join(directory,'queue.sqlite');
  const init=()=>spawnSync(process.execPath,[main,'--init','telegram',id,path],{encoding:'utf8',timeout:10_000});
  const initial=init();
  assert.equal(initial.status,0);
  const blank=readFileSync(path,'utf8');
  const draft=JSON.parse(blank);
  const token=String(draft.bindings[0].token);
  assert.equal(draft.bindings[0].id,id);
  assert.match(token,/^[\w-]{43}$/);
  assert.ok(!initial.stdout.includes(token) && !initial.stderr.includes(token));
  assert.deepEqual(draft.bindings[0].credentials,{platform:'telegram',secret:'',botToken:'',botUsername:''});
  assert.equal(init().status,1);
  assert.equal(readFileSync(path,'utf8'),blank);
  const check=()=>spawnSync(process.execPath,[main,'--check',path],{encoding:'utf8',timeout:10_000});
  assert.equal(check().status,1);
  draft.port=port;
  Object.assign(draft.bindings[0].credentials,credentials);
  writeFileSync(path,JSON.stringify(draft));
  if (process.platform!=='win32') {
    chmodSync(path,0o644);
    assert.equal(check().status,1);
    chmodSync(path,0o600);
  }
  const valid=check();
  assert.equal(valid.status,0);
  assert.match(valid.stdout,/未联网或启动服务/);
  assert.ok(!existsSync(directory));
  let stop=await boot(path,output);
  try {
    if (process.platform!=='win32') {
      assert.equal(statSync(directory).mode&0o777,0o700);
      assert.equal(statSync(state).mode&0o777,0o600);
    }
    const {binding}=await host.call('im.save',{commandId:randomUUID(),binding:rule,
      edit:{id,expectedRevision:direct.binding.revision},relay:{url,token}});
    const list=()=>host.app.ctx.bots.repo.list('');
    await waitFor(()=>list().bindings[0]?.relay?.state==='online','独立收件机已连通');
    const post=async()=>{
      const response=await fetch(url+binding.callbackPath,{method:'POST',redirect:'error',
        headers:{'x-telegram-bot-api-secret-token':credentials.secret,connection:'close'},
        body:JSON.stringify({update_id:7,message:{chat:{id:11},from:{id:22},text:'ruddan run standalone-test',message_id:10}})});
      assert.equal(response.status,200);
      await response.text();
    };
    await host.app.close();
    t.mock.method(host.app,'close',async()=>{});
    await post();
    await waitFor(()=>existsSync(output) && readFileSync(output,'utf8').includes('任务已排队'),'停机期间收件机独立回复');
    await stop();
    const bytes=readFileSync(state);
    for (const value of [token,credentials.secret,credentials.botToken,'standalone-test']) assert.ok(!bytes.includes(value));
    stop=await boot(path,output);
    await post();
    await host.restart();
    await waitFor(()=>list().offline?.length===1,'重启交接');
    assert.equal(host.claude.sessions.length,0);
    const pick={id,expectedRevision:binding.revision,inputId:list().offline![0]!.id};
    assert.equal((await host.call('im.inspectOffline',pick)).prompt,'standalone-test');
    await host.call('im.resolveOffline',{...pick,decision:'start'});
    await waitFor(()=>!!host.claude.sessions[0]?.received.length,'人工确认后启动');
    assert.deepEqual(host.claude.sessions.map(s=>s.received),[['write:standalone-test']]);
    assert.equal(readFileSync(output,'utf8').match(/任务已排队/g)?.length,1);
    assert.equal(list().offline?.length,0);
  } finally { await stop(); }
});
