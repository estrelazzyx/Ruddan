import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { receiverCode, receiverProxy, receiverToken } from './receiver-code.ts';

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
