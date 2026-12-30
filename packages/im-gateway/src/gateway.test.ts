import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImGateway, approvalValue, issueHintsOf, parseApprovalValue, parseCommand } from './gateway.ts';
import type { ApprovalDecision, GatewayOptions, ImStartRequest } from './gateway.ts';
import { GENERIC_NOTICE, parseInbound, renderNotification } from './model.ts';
import type { NoticeInput } from './model.ts';
import { signSlack } from './verify.ts';
import type { InboundRequest, Platform, PlatformSecret } from './verify.ts';

const NOW = 1_700_000_000_000;
const NOW_S = Math.floor(NOW / 1000);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const SLACK: PlatformSecret = { platform: 'slack', secret: 'whsec' };

function harness(options: Partial<GatewayOptions> = {}) {
  const started: ImStartRequest[] = [];
  const decisions: ApprovalDecision[] = [];
  let clock = NOW;
  const gateway = new ImGateway({
    isAllowed: (actor) => actor.userId === 'u-alice',
    startThread: (request) => {
      started.push(request);
    },
    decideApproval: (decision) => {
      decisions.push(decision);
    },
    binding: { project: 'shop', environmentId: 'mac' },
    now: () => clock,
    ...options,
  });
  return { gateway, started, decisions, tick: (ms: number) => {
    clock += ms;
  } };
}

function slackEvent(payload: unknown, user: string | null = 'u-alice'): InboundRequest {
  const body = bytes(JSON.stringify({ type: 'event_callback', event: { type: 'message', user, channel: 'C1', text: payload } }));
  const timestamp = String(NOW_S);
  return { headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signSlack('whsec', timestamp, body) }, body };
}

function slackClick(value: string, user = 'u-alice'): InboundRequest {
  const body = bytes(JSON.stringify({ type: 'block_actions', user: { id: user }, channel: { id: 'C1' }, actions: [{ value }] }));
  const timestamp = String(NOW_S);
  return { headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signSlack('whsec', timestamp, body) }, body };
}

test('FR-ORG-07 FR-PRM-11 派活：固定监督、带外部来源标记，issue 引用原样带出', async () => {
  const { gateway, started } = harness();
  const result = await gateway.handle(SLACK, slackEvent('<@UBOT> marina run 修一下 acme/shop#123 的登录'));
  assert.equal(result.status, 'started');
  assert.deepEqual(started, [
    {
      platform: 'slack',
      chatId: 'C1',
      actor: { platform: 'slack', userId: 'u-alice' },
      prompt: '修一下 acme/shop#123 的登录',
      project: 'shop',
      environmentId: 'mac',
      issueHints: ['acme/shop#123'],
      mode: 'supervised',
      source: { origin: 'im', triggerId: 'im:slack:C1', external: true },
    },
  ]);
  // 命令里没有写模式这件事：机器人发起的线程只能是监督。
  const again = await gateway.handle(SLACK, slackEvent('marina run --mode fullAccess 随便做点什么'));
  assert.equal(again.status, 'started');
  assert.equal(started[1]?.mode, 'supervised');
  assert.deepEqual(issueHintsOf('a/b#1 a/b#1 c/d.git#22 纯文字'), ['a/b#1', 'c/d.git#22']);
  assert.deepEqual(issueHintsOf('没有引用'), []);
});

test('FR-PRM-10 审批：只有白名单里的人可以，重复答复只生效一次', async () => {
  const { gateway, decisions } = harness();
  // 白名单外的人，以及认不出是谁的：明说无权，什么都不交上去。
  const mallory = await gateway.handle(SLACK, slackEvent('marina approve in-1', 'u-mallory'));
  assert.equal(mallory.status, 'replied');
  if (mallory.status === 'replied') {
    assert.equal(mallory.key, 'notAllowed');
    assert.match(mallory.text, /无权操作/);
  }
  assert.equal((await gateway.handle(SLACK, slackEvent('marina approve in-1', null))).status, 'replied');
  assert.equal((await gateway.handle(SLACK, slackEvent('marina run 做点什么', 'u-mallory'))).status, 'replied');
  assert.deepEqual(decisions, []);

  // 白名单里的人：文字命令与按钮都能答复。
  const first = await gateway.handle(SLACK, slackEvent('marina approve in-1'));
  assert.deepEqual(first, { status: 'decided', inboxItemId: 'in-1', decision: 'approve' });
  assert.deepEqual(decisions, [{ inboxItemId: 'in-1', decision: 'approve', actor: { platform: 'slack', userId: 'u-alice' } }]);
  // 连点、换一种方式再答：以第一次为准，不产生第二次生效。
  assert.deepEqual(await gateway.handle(SLACK, slackEvent('marina reject in-1')), { status: 'already-decided', inboxItemId: 'in-1' });
  assert.deepEqual(await gateway.handle(SLACK, slackClick(approvalValue('in-1', 'reject'))), { status: 'already-decided', inboxItemId: 'in-1' });
  assert.equal(decisions.length, 1);
  const reject = await gateway.handle(SLACK, slackClick(approvalValue('in-2', 'reject')));
  assert.deepEqual(reject, { status: 'decided', inboxItemId: 'in-2', decision: 'reject' });
  assert.deepEqual(await gateway.handle(SLACK, slackClick(approvalValue('in-2', 'reject'))), { status: 'already-decided', inboxItemId: 'in-2' });
  assert.equal(decisions.length, 2);

  // 回调数据不合法：不交上去。
  assert.equal((await gateway.handle(SLACK, slackClick('something-else'))).status, 'ignored');
  assert.equal((await gateway.handle(SLACK, slackEvent('marina approve'))).status, 'replied');
  assert.equal(decisions.length, 2);
});

test('FR-PRM-10 审批没交上去时不算处理过，可以重试', async () => {
  let attempts = 0;
  const { gateway } = harness({
    decideApproval: () => {
      attempts += 1;
      throw new Error('服务端暂时不可用');
    },
  });
  await assert.rejects(gateway.handle(SLACK, slackEvent('marina approve in-9')), /暂时不可用/);
  await assert.rejects(gateway.handle(SLACK, slackEvent('marina approve in-9')), /暂时不可用/);
  assert.equal(attempts, 2);
});

test('FR-ORG-13 没有校验通过的消息什么都不会触发', async () => {
  const { gateway, started, decisions } = harness();
  const forged: InboundRequest = { headers: { 'x-slack-request-timestamp': String(NOW_S), 'x-slack-signature': 'v0=' + 'ab'.repeat(32) }, body: bytes(JSON.stringify({ type: 'event_callback', event: { type: 'message', user: 'u-alice', channel: 'C1', text: 'marina run 删库' } })) };
  assert.deepEqual(await gateway.handle(SLACK, forged), { status: 'rejected', reason: 'bad-signature', detail: 'X-Slack-Signature 对不上' });
  assert.equal((await gateway.handle({ platform: 'slack' }, forged)).status, 'rejected');
  assert.deepEqual(started, []);
  assert.deepEqual(decisions, []);
  // 没校验通过的消息也不进留存记录。
  assert.deepEqual(gateway.retention(), []);
});

test('FR-ORG-13 留存：经中转的请求只记元数据，到期清理', async () => {
  const { gateway, tick } = harness({ retentionMs: 1000 });
  await gateway.handle(SLACK, slackEvent('marina run 第一件'));
  await gateway.handle(SLACK, slackEvent('随便聊聊'));
  // 经中转的请求都记一笔，包括不是命令的那条；只记平台、形态、时间。
  const records = gateway.retention();
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => [record.platform, record.kind, record.receivedAt, record.expiresAt]),
    [
      ['slack', 'message', NOW, NOW + 1000],
      ['slack', 'message', NOW, NOW + 1000],
    ],
  );
  assert.deepEqual(records.map((record) => Object.keys(record).sort()), [['expiresAt', 'id', 'kind', 'platform', 'receivedAt'], ['expiresAt', 'id', 'kind', 'platform', 'receivedAt']]);
  // 只记元数据：不记内容、不记发件人。
  assert.equal(JSON.stringify(records).includes('第一件'), false);
  assert.equal(JSON.stringify(records).includes('u-alice'), false);
  tick(999);
  assert.equal(gateway.retention().length, 2);
  tick(1);
  assert.equal(gateway.retention().length, 0);
});

test('FR-ORG-07 没有绑定项目和环境时不派活，明说原因；认不出的话给出用法', async () => {
  const { gateway, started } = harness({ binding: null });
  const result = await gateway.handle(SLACK, slackEvent('marina run 做点什么'));
  assert.equal(result.status, 'replied');
  if (result.status === 'replied') {
    assert.equal(result.key, 'noBinding');
    assert.match(result.text, /还没有绑定项目和环境/);
  }
  assert.deepEqual(started, []);

  const bound = harness();
  assert.equal((await bound.gateway.handle(SLACK, slackEvent('marina run   '))).status, 'replied');
  assert.equal((await bound.gateway.handle(SLACK, slackEvent('大家好，今天天气不错'))).status, 'ignored');
  const help = await bound.gateway.handle(SLACK, slackEvent('marina frobnicate'));
  assert.equal(help.status, 'replied');
  if (help.status === 'replied') assert.equal(help.key, 'unknownCommand');
  assert.deepEqual(bound.started, []);
});

test('FR-ORG-07 握手挑战原样回显', async () => {
  const { gateway } = harness();
  const body = bytes(JSON.stringify({ type: 'url_verification', challenge: 'abc-9527' }));
  const timestamp = String(NOW_S);
  const ping: InboundRequest = { headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signSlack('whsec', timestamp, body) }, body };
  assert.deepEqual(await gateway.handle(SLACK, ping), { status: 'challenge', response: { challenge: 'abc-9527' } });
});

const NOTICE: NoticeInput = {
  kind: 'approval',
  threadTitle: '登录重构',
  projectName: 'shop',
  inboxItemId: 'in-7',
  summary: 'rm -rf build',
};
const PLATFORMS: readonly Platform[] = ['slack', 'discord', 'telegram', 'feishu', 'dingtalk', 'wecom'];

test('FR-NTF-08 FR-NTF-03 隐私模式下通知只有通用内容：不带标题、项目名、摘要，也没有按钮', () => {
  for (const platform of PLATFORMS) {
    const private_ = renderNotification(platform, NOTICE, { privacyMode: true });
    const wire = JSON.stringify(private_.payload);
    assert.equal(wire.includes('登录重构'), false, platform);
    assert.equal(wire.includes('shop'), false, platform);
    assert.equal(wire.includes('rm -rf'), false, platform);
    assert.equal(wire.includes('in-7'), false, platform);
    assert.equal(private_.text, GENERIC_NOTICE.approval.zh, platform);
    assert.equal(renderNotification(platform, NOTICE, { privacyMode: true, locale: 'en' }).text, GENERIC_NOTICE.approval.en, platform);
  }
  // 正常模式带正文；审批与提问带按钮，其他类型不带。
  // 未指定模板的钉钉预览保留文字命令。
  const buttonMarker = (platform: Platform): string =>
    platform === 'dingtalk' ? 'ruddan approve in-7' : approvalValue('in-7', 'approve');
  for (const platform of PLATFORMS) {
    const normal = renderNotification(platform, NOTICE);
    const wire = JSON.stringify(normal.payload);
    assert.equal(wire.includes('登录重构') && wire.includes('shop') && wire.includes('rm -rf'), true, platform);
    assert.equal(normal.text.includes('登录重构'), true, platform);
    assert.equal(wire.includes(buttonMarker(platform)), true, platform);
    const ready = renderNotification(platform, { ...NOTICE, kind: 'ready', inboxItemId: null, summary: null });
    const readyWire = JSON.stringify(ready.payload);
    assert.equal(readyWire.includes('approval:') || readyWire.includes('marina approve'), false, platform);
    const question = renderNotification(platform, { ...NOTICE, kind: 'question', summary: '用哪个端口？' });
    assert.equal(JSON.stringify(question.payload).includes(buttonMarker(platform)), true, platform);
  }
});

test('FR-NTF-08 网关按隐私模式的开关渲染通知', () => {
  const { gateway } = harness({ privacyMode: false });
  assert.equal(JSON.stringify(gateway.render('telegram', NOTICE).payload).includes('登录重构'), true);
  let privacy = false;
  const dynamic = harness({ privacyMode: () => privacy });
  privacy = true;
  assert.equal(JSON.stringify(dynamic.gateway.render('telegram', NOTICE).payload).includes('登录重构'), false);
  // 单次调用不能关闭主机已启用的隐私策略。
  assert.equal(dynamic.gateway.render('telegram', NOTICE, { privacyMode: false }).text, GENERIC_NOTICE.approval.zh);
  // 调用方可以单独指定语言。
  assert.equal(dynamic.gateway.render('telegram', NOTICE, { locale: 'en' }).text, GENERIC_NOTICE.approval.en);
});

test('FR-ORG-07 各平台的入站解析：文本消息、按钮回调、握手、认不出的形态', () => {
  assert.deepEqual(parseInbound('slack', JSON.stringify({ type: 'event_callback', event: { type: 'message', user: 'U1', channel: 'C1', text: '你好' } })), {
    platform: 'slack', kind: 'message', chatId: 'C1', userId: 'U1', text: '你好', challenge: null,
  });
  // 机器人自己发的、带子类型的，都不是在跟机器人说话。
  assert.equal(parseInbound('slack', JSON.stringify({ type: 'event_callback', event: { type: 'message', bot_id: 'B1', channel: 'C1', text: 'x' } })).kind, 'ignored');
  assert.equal(parseInbound('slack', 'not json').kind, 'ignored');

  assert.deepEqual(parseInbound('discord', JSON.stringify({ type: 1 })).challenge, { type: 1 });
  assert.deepEqual(
    parseInbound('discord', JSON.stringify({ type: 2, channel_id: 'ch1', member: { user: { id: 'u9' } }, data: { name: 'marina', options: [{ name: 'run', type: 1, options: [{ name: 'prompt', value: '跑测试' }] }] } })),
    { platform: 'discord', kind: 'message', chatId: 'ch1', userId: 'u9', text: 'marina run 跑测试', challenge: null },
  );
  assert.equal(parseInbound('discord', JSON.stringify({ type: 4 })).kind, 'ignored');

  assert.deepEqual(parseInbound('telegram', JSON.stringify({ callback_query: { data: 'approval:in-1:approve', from: { id: 42 }, message: { chat: { id: -100 } } } })), {
    platform: 'telegram', kind: 'callback', chatId: '-100', userId: '42', text: 'approval:in-1:approve', challenge: null,
  });
  assert.equal(parseInbound('telegram', JSON.stringify({ message: { chat: { id: 5 }, from: { id: 9 }, text: '/marina run 好' } })).text, '/marina run 好');

  assert.deepEqual(parseInbound('feishu', JSON.stringify({ type: 'url_verification', challenge: 'ok' })).challenge, { challenge: 'ok' });
  assert.equal(
    parseInbound('feishu', JSON.stringify({ type: 'card.action.trigger', open_id: 'ou_1', open_chat_id: 'oc_1', action: { value: { marina: 'approval:in-3:reject' } } })).text,
    'approval:in-3:reject',
  );
  assert.equal(
    parseInbound('feishu', JSON.stringify({ header: { event_type: 'im.message.receive_v1' }, event: { sender: { sender_id: { open_id: 'ou_2' } }, message: { chat_id: 'oc_2', content: '{"text":"_user_1 marina run 加日志"}' } } })).text,
    '_user_1 marina run 加日志',
  );

  assert.equal(parseInbound('dingtalk', JSON.stringify({ msgtype: 'text', text: { content: 'marina run 加日志' }, conversationId: 'cid', senderStaffId: 's1' })).userId, 's1');
  assert.equal(parseInbound('dingtalk', JSON.stringify({ something: 'else' })).kind, 'ignored');
  assert.equal(parseInbound('wecom', JSON.stringify({ msgtype: 'text', text: { content: 'marina approve in-1' }, from: { userid: 'zhangsan' }, chatid: 'ch' })).userId, 'zhangsan');
});

test('命令解析', () => {
  assert.deepEqual(parseCommand('ruddan run 生成发布说明'), { type: 'run', prompt: '生成发布说明' });
  assert.deepEqual(parseCommand('/ruddan approve in-1'), { type: 'approval', inboxItemId: 'in-1', decision: 'approve' });
  assert.deepEqual(parseCommand('Ruddan reject in-2'), { type: 'approval', inboxItemId: 'in-2', decision: 'reject' });
  assert.deepEqual(parseCommand('/ruddan status'), { type: 'status' });
  assert.deepEqual(parseCommand('<@UBOT> ruddan status r-0ab1234ef5'), { type: 'status', taskRef: 'R-0AB1234EF5' });
  assert.deepEqual(parseCommand('ruddan status [R-0AB1234EF5]'), { type: 'status', taskRef: 'R-0AB1234EF5' });
  for (const invalid of ['[R-0AB1234EF5','R-0AB1234EF5]','[[R-0AB1234EF5]]','[R-0AB1234EF5] run test','[R-0AB1234EF5]\nreject x']) {
    assert.deepEqual(parseCommand('ruddan status '+invalid),{ type: 'help' });
  }
  assert.deepEqual(parseCommand('ruddan status run change'), { type: 'help' });
  assert.deepEqual(parseCommand('ruddan status R-1234567890 extra'), { type: 'help' });
  assert.equal(parseCommand('ruddanbot run test'), null);
  assert.deepEqual(parseCommand('marina run 给登录补测试'), { type: 'run', prompt: '给登录补测试' });
  assert.deepEqual(parseCommand('/marina approve in-1'), { type: 'approval', inboxItemId: 'in-1', decision: 'approve' });
  assert.deepEqual(parseCommand('<@UBOT> marina reject in-2'), { type: 'approval', inboxItemId: 'in-2', decision: 'reject' });
  assert.deepEqual(parseCommand('MARINA RUN 大小写'), { type: 'run', prompt: '大小写' });
  assert.deepEqual(parseCommand('marina'), { type: 'help' });
  assert.deepEqual(parseCommand('marina approve'), { type: 'help' });
  assert.equal(parseCommand('今天天气不错'), null);
  assert.equal(parseCommand('marinabot run x'), null);
  assert.deepEqual(parseApprovalValue('approval:in-1:approve'), { type: 'approval', inboxItemId: 'in-1', decision: 'approve' });
  assert.equal(parseApprovalValue('approval:../etc:approve'), null);
  assert.equal(parseApprovalValue('approve:in-1'), null);
});
