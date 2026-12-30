import assert from 'node:assert/strict';
import test from 'node:test';
import { GENERIC_NOTICE, platformConfigFields, receivePlatform, renderNotification, sendPlatform, validatePlatformConfig } from '../index.ts';
import type { Platform, PlatformConfig, SendOptions } from '../index.ts';
import { cachedToken, invalidateToken, requestJson, tokenKey } from './http.ts';

const chat = {
  telegram: '-100321', feishu: 'oc_X', dingtalk: 'user:008', wecom: 'member.2', slack: 'C400', discord: '110001',
};
const bots: Record<Platform, PlatformConfig> = {
  telegram: { platform: 'telegram', secret: 'only-here', botToken: '123:local' },
  slack: { platform: 'slack', secret: 'local-slack', botToken: 'bot-1' },
  discord: { platform: 'discord', publicKey: '03'.repeat(32), botToken: 'bot-2', appId: '101' },
  feishu: { platform: 'feishu', appId: 'cli_ID', appSecret: 'local-app', token: 'local-vt' },
  dingtalk: { platform: 'dingtalk', appKey: 'app', appSecret: 'local-app', robotCode: 'robot' },
  wecom: { platform: 'wecom', corpId: 'corp', agentId: '7', corpSecret: 'local-corp', token: 'vt', encodingAesKey: 'Z'.repeat(43) },
};

function stub() {
  const calls: { url: URL; headers: Headers; body: string }[] = [];
  const options: SendOptions = { fetch: async (url, init) => {
    const target = new URL(String(url));
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.ok(init?.signal);
    calls.push({ url: target, headers: new Headers(init?.headers), body: String(init?.body ?? '') });
    if (target.pathname.endsWith('/internal')) return Response.json({ code: 0, tenant_access_token: 'local', expire: 7200 });
    if (target.pathname.endsWith('/gettoken')) return Response.json({ errcode: 0, access_token: 'test', expires_in: 7200 });
    if (target.pathname.endsWith('/accessToken')) return Response.json({ accessToken: 'sample', expireIn: 7200 });
    switch (target.hostname) {
      case 'api.telegram.org': return Response.json({ ok: true, result: { message_id: 2 } });
      case 'slack.com': return Response.json({ ok: true, ts: '23.45' });
      case 'discord.com': return Response.json({ id: '12002' });
      case 'open.feishu.cn': return Response.json({ code: 0, data: { message_id: 'om_demo' } });
      case 'qyapi.weixin.qq.com': return Response.json({ errcode: 0, msgid: 'm' });
      case 'api.dingtalk.com': return Response.json({ processQueryKey: 'task-key' });
      default: throw new Error('unexpected host');
    }
  } };
  return { calls, options };
}

test('FR-ORG-07 进度只在获取平台凭证后重读，撤回后不能发送旧结果，隐私和审批不接受正文替换', async () => {
  for (const platform of ['feishu','dingtalk','wecom'] as const) {
    const { calls, options } = stub();
    const input = { chatId:chat[platform], text:'已核准内容' };
    let reads = 0;
    const readStatus = () => { reads++; return '新进度'; };
    await sendPlatform(bots[platform], { ...input, privacy:true, readStatus }, options);
    await sendPlatform(bots[platform], { ...input, approvalId:'task', readStatus }, options);
    assert.equal(reads, 0);
    assert.doesNotMatch(calls.at(-2)!.body, /新进度|已核准内容|readStatus/);
    assert.match(calls.at(-1)!.body, /已核准内容/);
    const count = calls.length;
    await assert.rejects(sendPlatform(bots[platform], { ...input, readStatus: () => null }, options));
    await assert.rejects(sendPlatform(bots[platform], { ...input, readStatus: () => ' ' }, options));
    await assert.rejects(sendPlatform(bots[platform], { ...input, readStatus: () => 'A'.repeat(65537) }, options));
    assert.equal(calls.length, count);
    await sendPlatform(bots[platform], { ...input, readStatus }, options);
    assert.equal(reads, 1);
    assert.match(calls.at(-1)!.body, /新进度/);
    assert.doesNotMatch(calls.at(-1)!.body, /已核准内容|readStatus/);
  }
});

test('FR-ORG-07 平台明确退回失效凭证后重取，第二次提交使用新进度', async () => {
  for (const platform of ['feishu','wecom'] as const) {
    const { options, calls } = stub();
    const posted: string[] = [];
    let reads = 0;
    const wrapped: SendOptions = { deliveryId: 'stable', fetch: async (url, init) => {
      if (/\/(?:internal|gettoken)$/.test(new URL(String(url)).pathname)) return options.fetch(url,init);
      posted.push(String(init?.body));
      if (posted.length === 1) return Response.json(platform === 'feishu' ? {code:99991663} : {errcode:40014});
      return options.fetch(url,init);
    } };
    await sendPlatform(bots[platform], { chatId:chat[platform], text:'请求已收到',
      readStatus: () => ++reads === 1 ? '正在处理' : '已结束' }, wrapped);
    assert.equal(reads, 2);
    assert.equal(posted.length, 2);
    assert.match(posted[0]!, /正在处理/);
    assert.match(posted[1]!, /已结束/);
    if (platform === 'feishu') assert.notEqual(JSON.parse(posted[0]!).uuid, JSON.parse(posted[1]!).uuid);
    assert.equal(calls.length, 3);
  }
});

test('所有平台逐项检查配置，外部无法改动必填字段清单，失败只给出字段名', () => {
  for (const config of Object.values(bots)) {
    const fields = platformConfigFields(config.platform);
    assert.deepEqual(validatePlatformConfig(config), []);
    assert.deepEqual(validatePlatformConfig({ platform: config.platform }), fields.required);
    assert.deepEqual(validatePlatformConfig({ ...config, [fields.required[0]!]: ' \nsecret' }), [fields.required[0]!]);
    fields.required.length = 0;
    assert.ok(platformConfigFields(config.platform).required.length > 0);
    assert.equal(receivePlatform({ platform: config.platform }, { headers: {}, body: new Uint8Array() }).ok, false);
  }
  assert.deepEqual(validatePlatformConfig({ ...bots.discord, publicKey: 'oops', appId: '0' }), ['publicKey', 'appId']);
  assert.deepEqual(validatePlatformConfig({ ...bots.telegram, botToken: '1:a/text', secret: 'oops+' }), ['secret', 'botToken']);
  assert.deepEqual(validatePlatformConfig({ ...bots.wecom, agentId: '999999999999999999', encodingAesKey: 'x' }), ['agentId', 'encodingAesKey']);
});

test('六家隐私通知在生成请求前删除正文、操作编号、卡片与命令', async () => {
  for (const config of Object.values(bots)) {
    const { calls, options } = stub();
    const chatId = chat[config.platform];
    await sendPlatform(config, { chatId, text: 'secret_project', approvalId: 'op_TEST_11', privacy: true, locale: 'en' }, options);
    const outbound = calls.at(-1)!.body;
    assert.ok(outbound.includes(GENERIC_NOTICE.approval.en), config.platform);
    const body = JSON.parse(outbound);
    if (config.platform === 'dingtalk') assert.deepEqual(body.userIds, ['008']);
    else if (config.platform === 'discord') assert.equal(calls.at(-1)!.url.pathname, '/api/v10/channels/110001/messages');
    else assert.equal(body.chat_id ?? body.receive_id ?? body.touser ?? body.channel, chatId);
    assert.doesNotMatch(outbound, /approval:|secret_project|op_TEST_11|custom_id|callback_data|action_id|interactive|ruddan approve/i);
    await sendPlatform(config, { chatId, text: 'never send', kind: 'failed', privacy: true }, options);
    assert.ok(calls.at(-1)!.body.includes(GENERIC_NOTICE.failed.zh));
    assert.ok(!JSON.stringify(calls).includes('never send'));
  }
});

test('Telegram 消息与审批同送，按钮在限长内，无预览，长正文不切开代理对', async () => {
  const { options, calls } = stub();
  const id = 'z'.repeat(40);
  await sendPlatform(bots.telegram, { chatId: chat.telegram, text: 'text', approvalId: id }, options);
  const call = calls[0]!;
  assert.equal(call.url.href, 'https://api.telegram.org/bot123:local/sendMessage');
  assert.equal(call.headers.has('authorization'), false);
  const body = JSON.parse(call.body);
  assert.equal(body.text, 'text');
  assert.equal(body.parse_mode, undefined);
  assert.equal(body.link_preview_options.is_disabled, true);
  const [yes, no] = body.reply_markup.inline_keyboard[0];
  assert.equal(yes.callback_data, 'approval:' + id + ':approve');
  assert.ok(Buffer.byteLength(yes.callback_data) <= 64);
  assert.equal(no.callback_data, 'approval:' + id + ':reject');
  await sendPlatform(bots.telegram, { chatId: chat.telegram, text: 'x'.repeat(4094) + '👋abc' }, options);
  assert.equal(JSON.parse(calls[1]!.body).text, 'x'.repeat(4094) + '…');
});

test('消息预览与实际投递使用同一份平台数据，超长审批只提示回本机处理', async () => {
  for (const bot of Object.values(bots)) {
    const { options, calls } = stub();
    for (const summary of ['echo test', '长'.repeat(5500), 'command\u202eexe']) {
      const view = renderNotification(bot.platform, {
        kind: 'approval', threadTitle: 'test', projectName: 'demo', summary, inboxItemId: 'op_X',
      });
      await sendPlatform(bot, {
        chatId: chat[bot.platform], text: '需要你审批：test（demo）\n' + summary, approvalId: 'op_X',
      }, options);
      const body = JSON.parse(calls.at(-1)!.body);
      for (const [key, value] of Object.entries(view.payload as Record<string, unknown>)) {
        if (bot.platform === 'wecom' && key === 'template_card') {
          // 唯一的差别是正式投递按指定成员生成了本次任务号。
          assert.match(body.template_card.task_id, /^rd1_[a-zA-Z0-9_-]{1,124}$/);
          assert.deepEqual({ ...body.template_card, task_id: 'rd_preview' }, value);
        } else assert.deepEqual(body[key], value, bot.platform + ' ' + key);
      }
      if (summary === 'echo test') assert.ok(JSON.stringify(body).includes('op_X'));
      else {
        assert.doesNotMatch(JSON.stringify(body), /op_X|\u202e|长长/);
        assert.match(view.text, /Ruddan/);
      }
    }
  }
});

test('单次投递的权限包装器可共享主机令牌，但每次实际发送仍经过本次权限检查', async () => {
  const { options, calls } = stub();
  const tokenScope = {};
  const count = [0, 0];
  for (const i of [0, 1]) {
    await sendPlatform(bots.feishu, { text: 'test', chatId: chat.feishu }, {
      tokenScope, fetch: async (url, init) => {
        count[i] = count[i]! + 1;
        return options.fetch(url, init);
      },
    });
  }
  assert.deepEqual(count, [2, 1]);
  assert.equal(calls.filter(c => c.url.pathname.endsWith('/internal')).length, 1);
});

test('Slack 与 Discord 使用不同认证及按钮，阻止内容触发广播和链接预览', async () => {
  const { options, calls } = stub();
  for (const name of ['slack', 'discord'] as const) {
    await sendPlatform(bots[name], { chatId: chat[name], approvalId: 'abc', text: '@everyone <!channel> <@U9>' }, options);
  }
  const slack = calls[0]!;
  assert.equal(slack.url.href, 'https://slack.com/api/chat.postMessage');
  assert.equal(slack.headers.get('authorization'), 'Bearer bot-1');
  const s = JSON.parse(slack.body);
  assert.equal(s.blocks[0].text.type, 'plain_text');
  assert.ok(!s.text.includes('<!channel>'));
  assert.equal(s.unfurl_links, false);
  assert.equal(s.unfurl_media, false);
  assert.notEqual(s.blocks[1].elements[0].action_id, s.blocks[1].elements[1].action_id);
  assert.equal(s.blocks[1].elements[0].value, 'approval:abc:approve');
  const discord = calls[1]!;
  assert.equal(discord.url.href, 'https://discord.com/api/v10/channels/110001/messages');
  assert.equal(discord.headers.get('authorization'), 'Bot bot-2');
  const d = JSON.parse(discord.body);
  assert.deepEqual(d.allowed_mentions.parse, []);
  assert.equal(d.flags, 4);
  assert.equal(d.components[0].components[1].custom_id, 'approval:abc:reject');
});

test('拒绝错误目标、无效审批 ID 和已取消的投递，所有失败均不访问真实网络', async () => {
  const { calls, options } = stub();
  const message = { chatId: '1', text: 'ok' };
  for (const approvalId of ['', 'x'.repeat(41), 'a b', 'id:1']) {
    await assert.rejects(sendPlatform(bots.telegram, { ...message, approvalId }, options));
  }
  for (const platform of ['telegram', 'discord', 'wecom', 'dingtalk'] as const) {
    await assert.rejects(sendPlatform(bots[platform], { ...message, chatId: '@all' }, options));
  }
  // security-allow(plain-http): 负例使用内存客户端，并断言在尝试发请求之前就拒绝明文地址。
  for (const url of ['http://api.telegram.org/', 'https://example.invalid/', 'https://discord.com:9090/']) {
    await assert.rejects(requestJson(options, url, {}));
  }
  await assert.rejects(sendPlatform(bots.telegram, message, { ...options, signal: AbortSignal.abort() }));
  assert.equal(calls.length, 0);
});

test('错误、拒绝、非 JSON 和过大响应均不回显消息或凭据，也不自动重发', async () => {
  for (const response of [
    () => { throw new Error('secret from HTTP client'); },
    () => Response.json({ ok: false, description: 'secret' }),
    () => Response.json({ ok: true }, { status: 403 }),
    () => new Response('secret', { status: 302 }),
    () => new Response('not a JSON body'),
    () => new Response(JSON.stringify({ ok: true, content: 'a'.repeat(1024 * 1024) })),
  ]) {
    let calls = 0;
    const options: SendOptions = { fetch: async () => { calls++; return response(); } };
    await assert.rejects(sendPlatform(bots.telegram, { chatId: chat.telegram, text: 'sensitive' }, options), /^Error: IM delivery failed$/);
    assert.equal(calls, 1);
  }
});

test('缓存按 HTTP 客户端和账号隔离，旧 token 的迟到失效通知不会删掉新 token', async () => {
  const first = stub().options;
  const second = stub().options;
  const key = tokenKey('app', 'abc');
  assert.notEqual(key, tokenKey('appa', 'bc'));
  let count = 0;
  const load = async () => ({ token: 't-' + ++count, expiresIn: 7200 });
  assert.equal(await cachedToken(first, key, load), 't-1');
  assert.equal(await cachedToken(second, key, load), 't-2');
  invalidateToken(first, key, 't-1');
  assert.equal(await cachedToken(first, key, load), 't-3');
  invalidateToken(first, key, 't-1');
  assert.equal(await cachedToken(first, key, load), 't-3');
  await assert.rejects(cachedToken(first, 'unavailable', async () => { throw new Error('no'); }));
  assert.equal(await cachedToken(first, 'unavailable', load), 't-4');
});

test('公开收件接口拒绝超大、无效 UTF-8、错误方法与不可信计时参数', () => {
  const input = { headers: { 'x-telegram-bot-api-secret-token': 'only-here' }, body: Buffer.from('{"update_id":1}') };
  for (const change of [{ body: Buffer.alloc(1024 * 1024 + 1) }, { body: Buffer.from([0xff]) }, { method: 'PUT' }]) {
    assert.equal(receivePlatform(bots.telegram, { ...input, ...change }).reply.status, 400);
  }
  assert.equal(receivePlatform(bots.telegram, input, { toleranceMs: Infinity }).reply.status, 400);
  assert.equal(receivePlatform(bots.telegram, input, { now: NaN }).reply.status, 400);
  const unknown = { platform: 'toString' } as unknown as PlatformConfig;
  assert.equal(receivePlatform(unknown, input).ok, false);
});

test('飞书与 Discord 用发件记录识别同一次人工重发，改收件人、内容或不同通知均不合并', async () => {
  for (const name of ['feishu','discord'] as const) {
    const {calls,options}=stub();
    const submit=async (deliveryId='same-outbox-record',text='review',chatId=chat[name])=>{
      await sendPlatform(bots[name],{chatId,text},{...options,deliveryId});
      const body=JSON.parse(calls.at(-1)!.body);
      const key=name==='feishu'?body.uuid:body.nonce;
      assert.equal(typeof key,'string');
      assert.ok(key.length>0 && key.length<=25);
      assert.doesNotMatch(key,/review|outbox|same/);
      if (name==='discord') assert.equal(body.enforce_nonce,true);
      return key;
    };
    const key=await submit();
    assert.equal(await submit(),key);
    assert.notEqual(await submit('another'),key);
    assert.notEqual(await submit(undefined,'different'),key);
    assert.notEqual(await submit(undefined,undefined,name==='discord'?'321':'oc_2'),key);
  }
});

test('丢失或无法识别的回执标记为未知，明确拒绝和未取得令牌记为失败，不自动重投',async()=>{
  for (const [respond,outcome] of [
    [()=>new Response('bad gateway',{status:502}),'uncertain'],
    [()=>new Response('timeout',{status:408}),'uncertain'],
    [()=>new Response('{'),'uncertain'],
    [()=>Response.json({}),'uncertain'],
    [()=>new Response('no',{status:403}),'failed'],
    [()=>Response.json({ok:false}),'failed'],
    [()=>Response.json({ok:false},{status:429}),'failed'],
  ] as const) {
    let calls=0;
    await assert.rejects(sendPlatform(bots.telegram,{chatId:chat.telegram,text:'sample'},{
      fetch:async()=>{calls++;return respond();},
    }),{outcome,message:'IM delivery failed'});
    assert.equal(calls,1);
  }
  for (const name of Object.keys(bots) as Platform[]) {
    const {options,calls}=stub();
    let deliveries=0;
    await assert.rejects(sendPlatform(bots[name],{chatId:chat[name],text:'sample'},{
      fetch:async(url,init)=>{
        if (/\/(?:gettoken|accessToken|internal)(?:\?|$)/.test(String(url))) return options.fetch(url,init);
        deliveries++;
        return Response.json({unexpected:'do not expose'});
      },
    }),{outcome:'uncertain',message:'IM delivery failed'});
    assert.equal(deliveries,1);
    assert.ok(calls.length<=1);
  }
  for (const name of ['dingtalk','wecom','feishu'] as const) {
    let authCalls=0;
    await assert.rejects(sendPlatform(bots[name],{chatId:chat[name],text:'sample'},{
      fetch:async()=>{authCalls++;throw new Error('lost token reply');},
    }),{outcome:'failed'});
    assert.equal(authCalls,1);
  }
});

test('请求超时会及时释放队列，即使注入的 HTTP 客户端或响应正文尚未返回',async t=>{
  for (const stage of ['fetch','read']) {
    const timeout=new AbortController();
    const mock=t.mock.method(AbortSignal,'timeout',()=>timeout.signal);
    let rescue!:()=>void;
    let cancelled=false;
    let attempts=0;
    const pending=sendPlatform(bots.telegram,{chatId:chat.telegram,text:'hello'},{
      fetch:async()=>{
        attempts++;
        if(stage==='fetch') return new Promise<Response>(resolve=>{rescue=()=>resolve(Response.json({ok:true}));});
        return new Response(new ReadableStream({
          start(controller){rescue=()=>{if(!cancelled)controller.close();};},
          cancel(){cancelled=true;},
        }));
      },
    });
    const result=pending.then(()=> 'sent',err=>err.outcome);
    try {
      await new Promise(resolve=>setImmediate(resolve));
      timeout.abort();
      const verdict=await Promise.race([result,new Promise(resolve=>setImmediate(()=>resolve('blocked')))]);
      assert.equal(verdict,'uncertain');
      assert.equal(attempts,1);
      if(stage==='read') assert.equal(cancelled,true);
    } finally { rescue();mock.mock.restore(); }
  }
});

test('无效或平台不支持的话题不能静默回退到主会话，通用隐私提醒也一样',async()=>{
  let calls=0;
  const options:SendOptions={fetch:async()=>{ calls++; return Response.json({ok:true}); }};
  for (const [platform,topicId] of [
    ['telegram','0'],['telegram','-5'],['telegram','1.1'],['telegram','9007199254740992'],
    ['slack',''],['slack','123'],['discord','12'],['feishu','23'],['wecom','14'],['dingtalk','15'],
  ] as const) {
    for (const privacy of [true,false]) {
      await assert.rejects(sendPlatform(bots[platform],{chatId:chat[platform],topicId,text:'only here',privacy},options),/Invalid IM delivery/);
    }
  }
  assert.equal(calls,0);
});
