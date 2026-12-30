import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ImBinding } from '../../../lib/transport.ts';
import { approvalRoute, callback, cardFields, newRoute, pendingRoute, relayChange, relayOrigin } from './route.ts';

const relay = { url: 'https://inbox.example.test', state: 'online', lastConnectedAt: null } as const;
const bot: ImBinding = {
  id: 'bot1', revision: 'v1', name: 'bot', driverId: 'claude', platform: 'dingtalk', environmentId: 'e1',
  projectId: '/repo', privacy: false, locale: 'zh', enabled: true, chatIds:['user:a'], senderIds:['a'], approverIds:['a'],
  callbackPath: '/api/im/bot1', credentialsReady:true, cardReady:true,
  lastReceivedAt:null, lastDeliveredAt:null, activeJobs:0,
};

it('卡片资料只决定审批方式，主机、成员与隐私设置均优先', () => {
  assert.equal(approvalRoute(bot,{}), 'card');
  assert.equal(approvalRoute({ ...bot, platform:'wecom' },{}),'card');
  assert.equal(approvalRoute({ ...bot, approvalCards:false },{}), 'text');
  assert.equal(approvalRoute({ ...bot, cardReady:false },{}), 'text');
  assert.equal(approvalRoute({ ...bot, platform:'telegram' },{}), 'native');
  assert.equal(approvalRoute({ ...bot, privacy:true },{}), 'local');
  assert.equal(approvalRoute({ ...bot, approverIds:[] },{}), 'local');
  for (const notificationPolicy of ['private','off','noApproval'] as const) {
    assert.equal(approvalRoute(bot,{notificationPolicy}),'local');
  }
});

it('钉钉卡片四项资料同填或全空，不用旧凭据填补新表单', () => {
  const keys=['cardTemplateId','cardRouteKey','cardSecret','corpId'];
  assert.deepEqual(cardFields(keys,{}),{ready:false,missing:[]});
  assert.deepEqual(cardFields(keys,{cardSecret:'key'}),{ready:false,missing:keys.filter(k=>k!=='cardSecret')});
  assert.deepEqual(cardFields(keys,Object.fromEntries(keys.map(k=>[k,'a']))),{ready:true,missing:[]});
});

it('只接受收件机源地址，拒绝账号、回调路径、查询串、空标记和非回环明文', () => {
  for (const text of ['https://test.invalid?','https://name@host.invalid','https://name:token@host.invalid',
    'https://host.invalid/path','https://host.invalid//#x','https://host.invalid#','https://host.invalid/?q=a',
    'http://host.invalid','http://localhost:8080','https://host.invalid\\a','http://','https://:9000']) {
    assert.equal(relayOrigin(text),undefined);
  }
  assert.equal(relayOrigin('https://INBOX.example.test:443/'),relay.url);
  assert.equal(relayOrigin('http://127.0.0.1:4351'),'http://127.0.0.1:4351');
});

it('收件令牌只在主动配置时写入，保留、关闭和替换三种请求可区分', () => {
  const saved = newRoute(relay);
  assert.equal(saved.token,'');
  assert.equal(relayChange(saved,relay),undefined);
  assert.equal(relayChange(newRoute(),relay),null);
  assert.equal(relayChange(newRoute()),undefined);
  const form={...saved,mode:'setup' as const,token:'a'.repeat(32)};
  assert.equal(pendingRoute(form),false);
  assert.deepEqual(relayChange(form,relay),{url:relay.url,token:form.token});
  for (const token of ['','a'.repeat(31),'a'.repeat(129),'x'.repeat(31)+'$']) {
    assert.equal(pendingRoute({...form,token}),true);
  }
  assert.equal(callback(bot,'http://127.0.0.1/'),'http://127.0.0.1/api/im/bot1');
  assert.equal(callback({...bot,relay},'http://127.0.0.1'),relay.url+bot.callbackPath);
});
