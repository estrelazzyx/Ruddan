/** Six real HTTP callbacks to one isolated Ruddan host. The driver and all outbound requests are simulated. */
import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { it } from 'node:test';
import type { ImPlatform } from '@marina/contracts';
import { jobHost } from '../../../test/job-host.ts';
import { waitFor } from '../../../test/helpers.ts';

type Hook = { method?: 'GET'; query?: URLSearchParams; headers?: Record<string, string>; body?: string };
const json = (input: unknown): Hook => ({ body: JSON.stringify(input) });
const key = randomBytes(32);
const discordKeys = generateKeyPairSync('ed25519');
const sample: Record<ImPlatform, { chat: string; credentials: Record<string, string> }> = {
  feishu: { chat: 'oc_10', credentials: { appId: 'cli_test', appSecret: 'example', token: 'verify', secret: 'encrypt' } },
  telegram: { chat: '-10001', credentials: { secret: 'bot-test', botToken: '321:synthetic', botUsername: 'rd_test_bot' } },
  dingtalk: { chat: 'group:cID+/=', credentials: { appKey: 'app', appSecret: 'local-app', robotCode: 'robot' } },
  wecom: { chat: '33', credentials: { agentId: '10', corpId: 'corp', token: 'sample', corpSecret: 'local',
    encodingAesKey: key.toString('base64').slice(0, 43) } },
  slack: { chat: 'C01', credentials: { secret: 'slack-test', botToken: 'bot' } },
  discord: { chat: '10001', credentials: { appId: '111', botToken: 'bot',
    publicKey: discordKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex') } },
};

function wecom(clear: string, echo = false): Hook {
  const bytes = Buffer.from(clear);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  const raw = Buffer.concat([randomBytes(16), size, bytes, Buffer.from('corp')]);
  const count = 32 - raw.length % 32;
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(raw), cipher.update(Buffer.alloc(count, count)), cipher.final()]).toString('base64');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'test';
  // security-allow(weak-hash): 仅在合成企业微信回调中按平台格式生成校验字段。
  const signature = createHash('sha1').update(['sample', timestamp, nonce, encrypted].sort().join('')).digest('hex');
  const query = new URLSearchParams({ timestamp, nonce, msg_signature: signature });
  if (echo) {
    query.set('echostr', encrypted);
    return { method: 'GET', query };
  }
  return {
    query, headers: { 'content-type': 'text/xml' },
    body: `<xml><ToUserName>corp</ToUserName><AgentID>10</AgentID><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
  };
}

function feishu(value: object): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update('encrypt').digest(), iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64');
  const body = JSON.stringify({ encrypt });
  const headers = { 'X-Lark-Request-Timestamp': ts, 'X-Lark-Request-Nonce': 'nonce',
    'X-Lark-Signature': createHash('sha256').update(ts + 'nonce' + 'encrypt').update(body).digest('hex') };
  return { body, headers };
}

function slack(value: object | URLSearchParams): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const form = value instanceof URLSearchParams;
  const body = form ? value.toString() : JSON.stringify(value);
  return { body, headers: {
    'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
    'X-Slack-Request-Timestamp': ts,
    'X-Slack-Signature': 'v0=' + createHmac('sha256', 'slack-test').update('v0:' + ts + ':' + body).digest('hex'),
  } };
}

function discord(value: object): Hook {
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ application_id: '111', ...value });
  return { body, headers: {
    'X-Signature-Timestamp': ts, 'X-Signature-Ed25519': sign(null, Buffer.from(ts + body), discordKeys.privateKey).toString('hex'),
  } };
}

function hook(platform: ImPlatform, event: string, actor: string, choice?: string, status?: string): Hook {
  const { chat } = sample[platform];
  const command = status === undefined ? choice ?? 'ruddan run ask-permission' : ('ruddan status ' + status).trim();
  switch (platform) {
    case 'feishu':
      return feishu({
        schema: '2.0', header: { app_id: 'cli_test', token: 'verify', event_id: event,
          event_type: choice ? 'card.action.trigger' : 'im.message.receive_v1' },
        event: choice ? { operator: { open_id: actor }, context: { open_chat_id: chat },
          action: { tag: 'button', value: { ruddan: choice } } } : {
          sender: { sender_id: { open_id: actor }, sender_type: 'user' },
          message: { chat_id: chat, message_id: 'om_' + event, message_type: 'text', content: JSON.stringify({ text: '@_user_1 ' + command }) },
        },
      });
    case 'telegram': {
      const from = { id: Number(actor), is_bot: false };
      const target = { id: Number(chat), type: 'supergroup' };
      const input = choice ? { callback_query: { id: 'cq' + event, from, data: choice, message: { chat: target, from: { id: 321 } } } }
        : { message: { text: command.replace('ruddan','/ruddan@rd_test_bot'), from, chat: target } };
      return { ...json({ update_id: Number(event), ...input }), headers: { 'X-Telegram-Bot-Api-Secret-Token': 'bot-test' } };
    }
    case 'wecom':
      return wecom(`<xml><ToUserName>corp</ToUserName><FromUserName>${actor}</FromUserName><AgentID>10</AgentID>` +
        `<MsgId>${event}</MsgId><MsgType>text</MsgType><Content><![CDATA[${command}]]></Content></xml>`);
    case 'dingtalk': {
      const timestamp = String(Date.now());
      return { ...json({ msgtype: 'text', senderStaffId: actor, robotCode: 'robot', conversationId: chat.slice(6),
        conversationType: '2', msgId: event, text: { content: command } }),
      headers: { timestamp, sign: createHmac('sha256', 'local-app').update(timestamp + '\nlocal-app').digest('base64') } };
    }
    case 'slack':
      return choice ? slack(new URLSearchParams({ payload: JSON.stringify({
        type: 'block_actions', user: { id: actor }, channel: { id: chat },
        actions: [{ type: 'button', action_ts: event + '.01', value: choice }],
      }) })) : slack({ type: 'event_callback', event_id: event,
        event: { type: 'app_mention', channel: chat, user: actor, text: '<@BOT> ' + command } });
    case 'discord':
      return discord({ id: event, type: choice ? 3 : 2, channel_id: chat, member: { user: { id: actor } },
        data: choice ? { component_type: 2, custom_id: choice } :
          { type: 1, name: 'ruddan', options: [status === undefined
            ? { name: 'run', type: 1, options: [{ name: 'task', value: 'ask-permission' }] }
            : { name: 'status', type: 1, options: status ? [{ name: 'ref', value: status }] : [] }] },
      });
  }
}

function simulatedDelivery(lifetime = 7200) {
  const notifications: { host: string; body: string }[] = [];
  const imFetch: typeof fetch = async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    assert.equal(init?.redirect, 'error');
    if (hostname === 'open.feishu.cn' && pathname.endsWith('/tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'fake', expire: lifetime });
    }
    if (hostname === 'api.dingtalk.com' && pathname.endsWith('/oauth2/accessToken')) {
      return Response.json({ accessToken: 'fake', expireIn: lifetime });
    }
    if (hostname === 'qyapi.weixin.qq.com' && pathname.endsWith('/gettoken')) {
      return Response.json({ errcode: 0, access_token: 'fake', expires_in: lifetime });
    }
    notifications.push({ host: hostname, body: String(init?.body) });
    if (hostname==='api.dingtalk.com' && pathname.endsWith('/createAndDeliver')) {
      const {outTrackId}=JSON.parse(String(init?.body));
      return Response.json({success:true,result:{outTrackId,deliverResults:[{success:true}]}});
    }
    switch (hostname) {
      case 'open.feishu.cn': return Response.json({ code: 0, data: { message_id: 'om_123' } });
      case 'api.telegram.org': return Response.json({ ok: true, result: { message_id: 123 } });
      case 'api.dingtalk.com': return Response.json({ processQueryKey: 'test-id' });
      case 'qyapi.weixin.qq.com': return Response.json({ errcode: 0, msgid: 'test-id' });
      case 'slack.com': return Response.json({ ok: true, ts: '23.56' });
      case 'discord.com': return Response.json({ id: '321' });
      default: throw new Error('Unknown IM platform');
    }
  };
  return { notifications, imFetch };
}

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
