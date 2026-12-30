import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { installation, type Policy } from '../src/im/relay/protocol.ts';
import { managedConfig, pendingBinding } from '../src/im/relay/local-config.ts';
import { BotReceiver } from '../src/im/relay/receiver.ts';
import { askBinding, readSetupCode } from '../src/im/relay/wizard.ts';
import { checkHeader, verifyCheck } from '../src/im/relay/probe.ts';
import type { PlatformConfig } from '@marina/im-gateway';

const variants:[PlatformConfig,boolean][]=[
  [{platform:'dingtalk',appKey:'test',appSecret:'fake',robotCode:'code'},false],
  [{platform:'dingtalk',appKey:'test',appSecret:'fake',robotCode:'code',cardTemplateId:'card',cardRouteKey:'route',cardSecret:'key',corpId:'fake'},true],
  [{platform:'telegram',secret:'test',botToken:'1234:mock'},false],
  [{platform:'telegram',secret:'test',botToken:'1234:mock',botUsername:'@example_bot'},true],
  [{platform:'feishu',appId:'cli_example',appSecret:'fake',token:'verify'},false],
  [{platform:'feishu',appId:'cli_example',appSecret:'fake',token:'verify',secret:'test'},true],
  [{platform:'wecom',corpId:'fake',agentId:'1000',corpSecret:'mock',token:'check',encodingAesKey:'X'.repeat(43)},false],
  [{platform:'slack',secret:'test',botToken:'fake'},false],
  [{platform:'discord',publicKey:'f'.repeat(64),botToken:'test',appId:'123456'},false],
];
function directory(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'ruddan-managed-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}
function link(platform:string,extra=false) {
  const id=randomUUID(),token=randomBytes(32).toString('base64url');
  return {id,token,code:['rd1',platform,id,extra?1:0,token].join('.')};
}

for (const [credentials,extra] of variants) it('首次接入只询问已配置字段 · '+credentials.platform+(extra?'（有选填）':''),async t=>{
  const {id,token,code}=link(credentials.platform,extra);
  const questions:string[]=[],messages:string[]=[];
  const input=[code,...Object.values(credentials).slice(1)];
  const reader=await askBinding({ask:async label=>{questions.push(label);assert.ok(input.length);return input.shift()!;},
    show:line=>messages.push(line)},[]);
  assert.deepEqual(reader,{id,token,credentials});
  assert.equal(questions.length,Object.keys(credentials).length);
  assert.equal(input.length,0);
  assert.equal(messages.join('').includes(token),false);
  const path=directory(t);
  const persist=pendingBinding(path,47910,reader,line=>messages.push(line));
  const now=Date.now();
  const receiver=new BotReceiver({bindings:[reader],database:':memory:',now:()=>now,
    beforeRegister:persist,fetch:async()=>{throw new Error('检查不应访问外部平台');}});
  t.after(()=>receiver.close());
  const nonce=randomBytes(24).toString('base64url');
  const header=receiver.check(id,checkHeader(id,token,nonce))!;
  assert.equal(verifyCheck(reader,nonce,header,now),'ready');
  assert.equal(verifyCheck(reader,'z'.repeat(32),header,now),'route');
  assert.equal(receiver.check(id,checkHeader(id,'w'.repeat(43),nonce)),undefined);
  const policy:Policy={platform:credentials.platform,revision:randomUUID(),chatIds:['1'],senderIds:['2'],approverIds:[],
    locale:'zh',private:false,cards:true};
  const hello={hello:true,nonce:randomUUID(),installation:'bad',policy};
  assert.throws(()=>receiver.pull(id,hello,new AbortController().signal));
  assert.equal(managedConfig(path).bindings.length,0);
  hello.installation=installation(token,credentials,hello.nonce);
  await receiver.pull(id,hello,new AbortController().signal);
  await receiver.pull(id,hello,new AbortController().signal);
  assert.deepEqual(managedConfig(path),{port:47910,bindings:[reader]});
  const file=join(path,'bindings',id+'.json');
  if (process.platform!=='win32') assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(readdirSync(join(path,'bindings')).length,1);
  const second=readFileSync(file);
  assert.throws(()=>pendingBinding(path,47910,{...reader,token:randomBytes(32).toString('base64url')},()=>{})(id));
  assert.deepEqual(readFileSync(file),second);
});

it('向导 · 格式错误只重新输入该项，拒绝不同版本和多余字段，无秘密回显',async()=>{
  const {code,id,token}=link('telegram');
  for (const bad of [code+'.',code.replace('rd1.','rd2.'),code.replace(id,'short'),code.replace('telegram','other'),
    code.replace('telegram','constructor'),code.replace('.0.','.2.'),code.slice(0,-1)]) assert.equal(readSetupCode(bad),undefined);
  const values=['not-a-code',code,'','test_header','not-a-telegram-token','123:local_fake'];
  const seen:string[]=[];
  const binding=await askBinding({show:x=>seen.push(x),ask:async title=>{seen.push(title);assert.ok(values.length);return values.shift()!;}},[]);
  assert.equal(values.length,0);
  assert.equal(binding.id,id);
  assert.equal(binding.token,token);
  assert.equal(binding.credentials.botToken,'123:local_fake');
  assert.doesNotMatch(seen.join(' '),/test_header|not-a-telegram-token|local_fake|not-a-code/);
  assert.ok(!seen.join(' ').includes(token));
});

it('向导 · 同机添加第二个机器人不会写错已有文件，端口不一致直接拒绝',async t=>{
  const home=directory(t);
  const routes=variants.slice(0,2).map(([credentials])=>{
    const {id,token}=link(credentials.platform);
    return {id,token,credentials};
  });
  const initial=routes[0]!;
  const save=pendingBinding(home,47922,initial,()=>{});
  save(routes[1]!.id);
  assert.deepEqual(managedConfig(home),{bindings:[],port:47910});
  save(initial.id);
  const original=readFileSync(join(home,'bindings',initial.id+'.json'));
  const stage=pendingBinding(home,47922,routes[1]!,()=>{});
  stage(initial.id);
  assert.equal(managedConfig(home).bindings.length,1);
  stage(routes[1]!.id);
  assert.deepEqual(readFileSync(join(home,'bindings',initial.id+'.json')),original);
  assert.deepEqual(managedConfig(home).bindings.map(b=>b.id).sort(),routes.map(b=>b.id).sort());
  assert.throws(()=>managedConfig(home,'47910'));
  assert.throws(()=>managedConfig(home,'80'));
});

it('向导 · 配置目录拒绝符号链接，不在目标目录留下新文件', {skip:process.platform==='win32'},t=>{
  const home=directory(t);
  const user=join(home,'user');
  mkdirSync(user,{mode:0o700});
  const {id,token}=link('telegram');
  symlinkSync(user,join(home,'bindings'));
  assert.throws(()=>managedConfig(home));
  assert.throws(()=>pendingBinding(home,47910,{id,token,credentials:variants[2]![0]},()=>{}));
  assert.equal(existsSync(join(user,id+'.json')),false);
});
