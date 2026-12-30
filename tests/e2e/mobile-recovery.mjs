// FR-RMT-16、18、20 / FR-INB-03、05、06。真实 Web 构建、远程网关和 SQLite，模拟智能体及网络故障。
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';
import { until } from './chrome.mjs';
import { route } from './loopback-route.mjs';

const marker = index => '【增量' + String(index).padStart(4, '0') + '】';
const text = page => page.evaluate(() => Array.from(document.querySelectorAll('.m-msg--agent > p'), el => el.textContent).join(''));
const ready = () => document.querySelector('.m-transcript__wrap')?.dataset.sync === 'live';
const offline = () => document.querySelector('.m-transcript__wrap')?.dataset.sync === 'offline';
const emptyInbox = () => !!document.querySelector('.m-inbox') &&
  !document.querySelector('.m-inbox__card,.m-inbox .m-error,.m-inbox .m-skeleton');
const approval = '.m-request--approval .m-request__options button:first-child:enabled';

async function pair(page, admin, alternate) {
  const grant = await admin.call('env.pair.create', { role: 'responder' });
  await page.fill('.m-join input[type=password]', grant.code);
  await page.click('.m-join button[type=submit]:enabled');
  await page.visible('.m-settings [data-dest=device][aria-current=page]');
  const panels = () => page.evaluate(() => [...document.querySelectorAll('.m-settings .m-indexed__panel:not([hidden])')]
    .map(el => el.id));
  assert.deepEqual(await panels(), ['panel-device']);
  await page.click('.m-settings [data-dest=routes]');
  await page.visible('.m-settings [data-dest=routes][aria-current=page]');
  assert.deepEqual(await panels(), ['panel-routes']);
  await page.fill('#panel-routes input[type=url]', alternate);
  const form = '#panel-routes form:has(input[type=url])';
  await page.evaluate(s => {
    const priority = document.querySelector(s + ' select');
    priority.value = '2';
    priority.dispatchEvent(new Event('change', { bubbles: true }));
  }, form);
  await page.click(form + ' button[type=submit]:enabled');
  await until(() => page.evaluate(target => Array.from(document.querySelectorAll('.m-set-row__label'))
    .some(el => el.textContent === target), new URL(alternate).host), '保存备用地址');
  const { devices } = await admin.call('session.list', {});
  assert.equal(devices.length, 1);
  return devices[0].id;
}

async function scenario({ admin, app, fake, directory, primary, backup, browser, local, port, seconds, count }) {
  const { thread } = await admin.call('thread.create', {
    title: '断网恢复验收', mode: 'supervised', driverId: 'fake', command: [process.execPath], cwd: directory,
  });
  const threadId = thread.id;
  await admin.call('thread.send', { threadId, clientMessageId: 'first', text: 'hang' });
  await until(() => fake.sessions[0]?.received.length === 1, '模拟会话启动');
  const session = fake.sessions[0];
  // 环境已有线程，桌面端直接进入收件箱，避免新用户首启流程影响测试。
  const desktop = await browser.page(local.url + '/#/inbox');
  await desktop.visible('.m-inbox');
  const phone = await browser.page(primary.url + '/#/settings', true);
  const deviceId = await pair(phone, admin, backup.url);
  await phone.evaluate(id => { location.hash = '/threads/' + id; }, threadId);
  await phone.wait(ready, '首次订阅');
  assert.equal(await phone.evaluate(() => innerWidth), 375);
  session.report({ type: 'text.delta', text: marker(0) });
  await until(async () => await text(phone) === 'hang' + marker(0), '断网前实时消息');

  // 仅统计方法调用次数，防止把服务端去重误认为客户端没有重放。
  const core = app.orchestrator;
  const execute = core.execute.bind(core);
  let replies = 0;
  core.execute = command => {
    if (command.type === 'inbox.respond') replies++;
    return execute(command);
  };
  // Chrome 断网状态不会可靠地关闭已建套接字，因此同时切断两条实际 TCP 路由。
  await phone.network(true);
  primary.disconnect();
  backup.disconnect();
  await phone.wait(offline, '断线提示');
  await until(() => app.remote.authenticated === 0, '远程连接断开');
  const start = performance.now();
  const before = app.orchestrator.getThread(threadId).lastSeq;
  const expected = 'hang' + Array.from({ length: count + 1 }, (_, i) => marker(i)).join('');
  const elapsed = () => performance.now() - start;
  console.error('手机两条路径已断开，开始计时 ' + seconds + ' 秒');
  // 断线开始、过半和即将恢复时分别产生事件。每批让出事件循环，让桌面端持续收取变化。
  const halfway = Math.ceil(count / 2);
  for (let i = 1; i <= count; i++) {
    if (i === halfway || i === count) await delay(Math.max(0, seconds * (i === halfway ? 500 : 900) - elapsed()));
    session.report({ type: 'text.delta', text: marker(i) });
    if (i % 200 === 0) await delay(1);
  }
  const request = {
    type: 'permission.request', requestId: 'file', kind: 'fileEdit', summary: '修改示例文件',
    detail: { paths: ['src/example.ts'], command: null },
    options: [{ id: 'yes', label: '允许' }, { id: 'no', label: '拒绝' }],
    optionOutcomes: { yes: 'allow', no: 'deny' },
  };
  session.report(request);
  session.report(request); // 提供方重复投递，收件箱和历史中都应只有一张审批卡。
  await desktop.visible(approval);
  assert.equal(await desktop.evaluate(() => document.querySelectorAll('.m-inbox__card').length), 1);
  await delay(Math.max(0, Math.ceil(seconds * 1000 - elapsed())));
  assert.equal(await phone.evaluate(offline), true);
  assert.equal(await text(phone), 'hang' + marker(0));
  assert.equal(app.remote.authenticated, 0);
  assert.deepEqual(session.received, ['write:hang']);
  const events = app.orchestrator.getThread(threadId).lastSeq - before;
  assert.ok(events > 500, '必须跨过订阅分页边界');
  const offlineMs = Math.round(elapsed());
  assert.ok(offlineMs >= seconds * 1000);
  // 唯一订阅此线程的是手机。核对从最后已显示的序号续传，防止重载历史掩盖漏页。
  const read = core.readEvents.bind(core);
  const cursors = [];
  let firstRead;
  core.readEvents = (id, from, limit) => {
    if (id === threadId) {
      firstRead ??= performance.now();
      cursors.push(from);
    }
    return read(id, from, limit);
  };
  const onlineAt = performance.now();
  backup.connect(port);
  await phone.network(false);
  await phone.wait(() => document.querySelector('.m-transcript__wrap')?.dataset.sync === 'live' &&
    !!document.querySelector('.m-request--approval .m-request__options button:enabled'), '补齐审批及消息', 30000);
  const completeAt = performance.now();
  core.readEvents = read;
  const recoveryMs = Math.round(completeAt - onlineAt);
  assert.ok(recoveryMs <= 30000, '断网恢复超过 30 秒');
  assert.deepEqual(cursors, Array.from({ length: Math.ceil(events / 500) }, (_, i) => before + 1 + 500 * i));
  const catchUpMs = Math.round(completeAt - firstRead);
  assert.equal(await text(phone), expected, '手机文字发生丢失、重复或错序');
  assert.equal(await phone.evaluate(() => document.querySelector('.m-request__files')?.textContent), 'src/example.ts');
  assert.equal(await phone.evaluate(() => document.documentElement.clientWidth === 375 &&
    document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, '手机横向溢出');
  assert.equal(app.remote.authenticated, 1);
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-request--approval').length), 1);
  const approvedAt = performance.now();
  await phone.click(approval);
  await desktop.wait(emptyInbox, '桌面待办消失');
  const approvalMs = Math.round(performance.now() - approvedAt);
  assert.ok(approvalMs <= 1000, '桌面审批同步超过一秒，实际 ' + approvalMs + ' ms');
  await phone.visible('.m-request--approval .m-request__outcome');
  assert.deepEqual(session.received, ['write:hang', 'respond:file:yes']);
  assert.equal((await admin.call('inbox.list', {})).items.length, 0);
  session.report(request);
  session.report({ type: 'text.delta', text: marker(count + 1) });
  await until(async () => await text(phone) === expected + marker(count + 1), '重连后实时增量');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-request--approval').length), 1);
  await verifyReplies({ session, phone, desktop, admin, backup, port });
  await verifyLostReceipt({ session, phone, desktop, admin, backup, port });
  assert.equal(replies, 3, '手机只能向主机送达三次答复，重连不能重放写操作');
  await verifyDesktopAnswer({ session, phone, desktop, backup, port });
  assert.equal(replies, 4, '桌面答复后手机不能重发过期待办');
  const revokedAt = performance.now();
  await admin.call('session.revokeDevice', { deviceId });
  await phone.visible('.m-join input[type=password]');
  const revokeMs = Math.round(performance.now() - revokedAt);
  assert.ok(revokeMs <= 5000, '撤销超过五秒');
  assert.equal(await phone.evaluate(() => !!document.querySelector('.m-inbox,.m-transcript')), false);
  await until(() => app.remote.authenticated === 0, '释放已撤销连接');
  return { offlineMs, events, deltas: count, pages: cursors.length, route: 'backup',
    recoveryMs, catchUpMs, approvalMs, revokeMs, replies, draftRetained: true,
    lostReceiptReplayed: false, desktopAnswerSynced: true };
}

async function verifyReplies({ session, phone, desktop, admin, backup, port }) {
  const draft = '选择第二个方案，保留中文。';
  const input = '.m-request--question .m-request__feedback input';
  const submit = '.m-request--question .m-request__feedback button';
  session.report({ type: 'question', requestId: 'plan', text: '选择一个方案',
    options: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }], recommendedOptionId: 'b' });
  await phone.fill(input + ':enabled', draft);
  await desktop.visible(input);
  const suggested = () => document.querySelector('.m-request--question .m-request__recommended')?.closest('button')?.textContent?.startsWith('乙') ?? false;
  const recommended = [await desktop.evaluate(suggested), await phone.evaluate(suggested),
    (await admin.call('inbox.list', {})).items[0]?.recommendedOptionId];
  assert.deepEqual(recommended, [true, true, 'b']);
  // 点击的瞬间网络仍然在线，请求已发出但无法送到主机。
  backup.pauseUpload();
  await phone.click(submit + ':enabled');
  await phone.visible('.m-request--question[aria-busy=true]');
  await phone.network(true);
  backup.disconnect();
  await phone.wait(offline, '再次断线');
  await phone.visible('.m-request--question [role=status]');
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.value, input), draft, '断线时应保留提问草稿');
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.disabled, submit), true);
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-request--question .m-request__options button:enabled').length), 0);
  await phone.fill(input + ':enabled', '请核对。');
  const revised = draft + '请核对。';
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.value, input), revised);
  backup.connect(port);
  await phone.network(false);
  await phone.wait(ready, '提问恢复订阅');
  await phone.visible(submit + ':enabled');
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.value, input), revised);
  assert.deepEqual(session.received, ['write:hang', 'respond:file:yes'], '没有自动重发回复');
  await phone.click(submit + ':enabled');
  await phone.visible('.m-request--question .m-request__outcome');
  await desktop.wait(emptyInbox, '桌面提问消失');
  assert.deepEqual(session.received, ['write:hang', 'respond:file:yes', 'respond:plan:' + revised]);
}

async function verifyLostReceipt({ session, phone, desktop, admin, backup, port }) {
  // 在收件箱内直接拒绝并反馈。只让主机收到请求，主动丢弃返回给手机的结果。
  session.report({
    type: 'permission.request', requestId: 'feedback', kind: 'fileEdit', summary: '修改另一个文件',
    detail: { paths: ['src/second.ts'], command: null },
    options: [{ id: 'yes', label: '允许' }, { id: 'no', label: '拒绝' }],
    optionOutcomes: { yes: 'allow', no: 'deny' },
  });
  await phone.evaluate(() => { location.hash = '/inbox'; });
  const draft = '  不要修改这个文件。  ';
  await phone.fill('.m-inbox .m-request__feedback input:enabled', draft);
  await desktop.visible(approval);
  backup.pauseDownload();
  await phone.click('.m-inbox .m-request__feedback button:enabled');
  await until(() => session.received.at(-1).startsWith('respond:feedback:'), '主机已处理反馈');
  assert.equal(session.received.at(-1), 'respond:feedback:' + draft, '反馈应原样交付，包括首尾空格');
  await desktop.wait(emptyInbox, '桌面反馈同步');
  await phone.network(true);
  backup.disconnect();
  await phone.visible('.m-inbox .m-request--approval [role=status]');
  assert.equal(await phone.evaluate(() => document.querySelector('.m-inbox .m-request__feedback input')?.value), draft);
  backup.connect(port);
  await phone.network(false);
  await phone.wait(emptyInbox, '回执丢失后按主机状态更新');
  assert.equal((await admin.call('inbox.list', {})).items.length, 0);
  assert.equal(session.received.filter(message => message.startsWith('respond:feedback:')).length, 1);
  assert.equal(session.received.length, 4);
}

async function verifyDesktopAnswer({ session, phone, desktop, backup, port }) {
  // 手机正在写草稿，桌面先答复。手机收到变更通知后，收件箱的刷新请求恰好断线。
  const draft = '还在编辑的答复';
  const input = '.m-inbox .m-request--question .m-request__feedback input';
  session.report({ type: 'question', requestId: 'other-device', text: '在哪里继续？',
    options: [{ id: 'desk', label: '桌面' }, { id: 'mobile', label: '手机' }] });
  await phone.fill(input + ':enabled', draft);
  backup.pauseUpload();
  await desktop.click('.m-inbox .m-request--question .m-request__options button:first-child:enabled');
  await desktop.wait(emptyInbox, '桌面答复完成');
  await until(() => backup.pendingUpload(), '手机刷新待办');
  await phone.network(true);
  backup.disconnect();
  await phone.visible('.m-inbox .m-error');
  await phone.visible('.m-inbox .m-request--question [role=status]');
  assert.equal(await phone.evaluate(s => document.querySelector(s)?.value, input), draft, '刷新失败时应保留待办草稿');
  backup.connect(port);
  await phone.network(false);
  await phone.wait(emptyInbox, '重连后移除桌面已答复的待办');
  assert.equal(session.received.at(-1), 'respond:other-device:desk');
  assert.equal(session.received.length, 5);
}

async function run({ dist, long, stress }) {
  const primary = await route();
  let backup;
  try {
    backup = await route();
    return await withMobileHost({ dist, origins: [primary.url] }, host => {
      primary.connect(host.port);
      backup.connect(host.port);
      return scenario({ ...host, primary, backup, seconds: long ? 600 : 2, count: stress ? 10001 : 513 });
    });
  } finally {
    primary.close();
    backup?.close();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { long: { type: 'boolean' }, stress: { type: 'boolean' }, dist: { type: 'string' } } });
  console.log(JSON.stringify(await run(values), null, 2));
}
