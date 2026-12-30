import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { directSetup, receiverCode, receiverProxy, receiverToken } from './receiver-code.ts';

const bot={id:crypto.randomUUID(),platform:'telegram' as const};

it('接入码仅对当前机器人、平台和所用字段有效，重新生成不复用连接令牌',()=>{
  const code=receiverCode(bot);
  assert.match(code,/^rd1\.telegram\.[a-f0-9-]{36}\.0\.[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(code,receiverCode(bot));
  assert.equal(receiverToken(bot,code)?.length,43);
  for (const changed of [{...bot,id:crypto.randomUUID()},{...bot,receiverOptional:true},{...bot,platform:'wecom' as const}]) {
    assert.equal(receiverToken(changed,code),undefined);
  }
  for (const invalid of [code+'.',code.slice(0,-1),code.replace('rd1','rd2'),code+'\nanother']) {
    assert.equal(receiverToken(bot,invalid),undefined);
  }
});

it('转发示例仅含两个完整路径。仅企业微信回调开启 GET，不插入任意地址文本',()=>{
  const output=receiverProxy(bot,'https://EXAMPLE.com:9443/')!;
  assert.ok(output.startsWith('example.com:9443 {'));
  assert.equal(output.split('path ').length,3);
  assert.ok(output.includes('path /api/im/'+bot.id+'\n'));
  assert.ok(output.includes('path /api/im-receiver/'+bot.id+'\n'));
  assert.doesNotMatch(output,/GET|\*|Bearer/);
  assert.match(output,/respond 404/);
  assert.equal(receiverProxy({...bot,platform:'wecom'},'https://example.com')!.match(/GET/g)?.length,1);
  for (const value of ['https://*.example.com','https://example.com/path','https://evil{code}.example.org',
    'https://example.com?foo=bar','https://x@a.com','http://127.0.0.1:47910','https://example.com\nroute']) {
    assert.equal(receiverProxy(bot,value),undefined);
  }
  assert.equal(receiverProxy({...bot,id:'*'},'https://example.com'),undefined);
});

it('直连只向当前本机端口转发此绑定的回调，重写 Host 并拒绝 Upgrade',()=>{
  const local='http://127.0.0.1:47123';
  const site=directSetup(bot,'https://BOT.example.org:8443/',local)!;
  assert.equal(site.url,'https://bot.example.org:8443/api/im/'+bot.id);
  assert.match(site.config,/^bot\.example\.org:8443 \{/);
  assert.ok(site.config.includes('path /api/im/'+bot.id+'\n'));
  assert.match(site.config,/method POST\n    header !Upgrade/);
  assert.match(site.config,/reverse_proxy 127\.0\.0\.1:47123 \{\n      header_up Host 127\.0\.0\.1:47123\n/);
  assert.doesNotMatch(site.config,/im-receiver|GET|\*|:47910|Authorization/);
  assert.equal(site.config.split('path ').length,2);
  assert.ok(site.config.endsWith('  handle {\n    respond 404\n  }\n}'));
  for(const value of ['https://*.example.com','https://example.com:0','https://example.org/api/im/',
    'https://user:token@example.org','https://example.org?token=sample','http://example.org',
    'https://example.org:9443','https://example.com#fragment','https://example.com\n',
    'https://example.com%0a','https://127.0.0.1:8443','https://user\\.example.org']) {
    assert.equal(directSetup(bot,value,local),undefined,value);
  }
  for(const target of ['http://localhost:8080','http://127.0.0.1:0','http://127.0.0.1:65536',
    'http://127.0.0.1:6161/other','https://example.com:47123']) {
    assert.equal(directSetup(bot,'https://bot.example.org',target),undefined);
  }
  assert.equal(directSetup({...bot,id:'*'},'https://bot.example.org',local),undefined);
  assert.match(directSetup({...bot,platform:'wecom'},'https://bot.example.org:9443',local)!.config,/method GET POST/);
  assert.ok(directSetup(bot,'https://bot.example.org:80',local)!.config.startsWith('https://'));
  assert.ok(directSetup(bot,'https://bot.example.org:88',local));
});
