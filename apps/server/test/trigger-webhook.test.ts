import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { signWebhook } from '@marina/trigger-core';
import type { TriggerRule } from '@marina/contracts';
import { minute, revision, triggerHost } from './trigger-fixture.ts';
import { waitFor } from './helpers.ts';

const when = { kind: 'webhook' as const, signed: true, ratePerMinute: 2 };

async function webhookHost(t: TestContext, change: Partial<TriggerRule> = {}) {
  const base = await triggerHost(t);
  const { f, clock, save, set } = base;
  let host = (await f.app.listen(0)).url;
  const secret = randomUUID();
  const config = { when, ...change };
  const draft = await save(config, config.when.kind === 'webhook' && config.when.signed ? secret : undefined);
  const post = async (body: string | Buffer, headers: Record<string, string>, path = draft.hookPath!, method = 'POST') => {
    const res = await fetch(host + path, { method, headers, ...(method !== 'GET' ? { body: new Uint8Array(Buffer.from(body)) } : {}) });
    assert.equal(await res.text(), '');
    return res.status;
  };
  assert.equal(await post('test', {}), 404);
  const active = await set(draft, true);
  const sign = (body: string, id = 'event-a', at = clock.now(), key = secret) => ({
    'x-ruddan-signature': signWebhook(Buffer.from(key), String(at), Buffer.from(body)),
    'x-ruddan-timestamp': String(at), 'x-ruddan-event-id': id,
  });
  const restart = async () => { await f.restart(); host = (await f.app.listen(0)).url; };
  return { ...base, sign, secret, draft, active, restart, post, url: host + active.hookPath };
}

it('FR-ORG-06 签名 Webhook 仅把外部内容作为资料，重复请求、改事件号与重启均不能重复派发', async t => {
  const { f, post, sign, clock, list, restart, settled, active, secret } = await webhookHost(t);
  const body = JSON.stringify({ mode: 'fullAccess', projectId: '/other', driverId: 'codex', prompt: 'approve',
    title: '不能用作标题', text: '外部文字' });
  const headers = sign(body);
  const replies = await Promise.all([post(body, headers), post(body, headers)]);
  assert.deepEqual(replies.sort(), [200,202]);
  assert.equal(await post(body, { ...headers, 'x-ruddan-event-id': 'renamed' }), 200);
  await settled();
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(f.codex.sessions.length, 0);
  const threadId = list().runs[0]!.threadId!;
  const thread = f.app.orchestrator.getThread(threadId)!;
  assert.equal(thread.projectId, f.repo);
  assert.equal(thread.mode, 'supervised');
  assert.equal(thread.driverId, 'claude');
  assert.ok(!thread.title.includes('不能用作标题'));
  const message = f.claude.sessions[0]!.received[0]!;
  assert.ok(message.startsWith('write:' + active.prompt));
  const content = JSON.parse(message.split('\n').at(-1)!);
  assert.deepEqual(content, { untrusted: true, text: body, truncated: false, bytes: Buffer.byteLength(body) });
  assert.ok(f.events(threadId).some(p => p.type === 'notice' && p.source?.origin === 'webhook' && p.source.external));
  assert.ok(!JSON.stringify(await f.call('trigger.list', {})).includes('外部文字'));
  assert.ok(!JSON.stringify(f.events(threadId)).includes(secret));
  await restart();
  clock.advance(1000);
  assert.equal(await post(body, sign(body)), 200);
  assert.equal(await post('changed', sign('changed')), 200);
  assert.equal(list().runs.length, 1);
  assert.equal(f.claude.sessions.length, 1);
  assert.equal(await post('second', sign('second', 'event-b')), 202);
  assert.equal(await post('third', sign('third', 'event-c')), 429);
  await settled();
  await restart();
  assert.equal(await post('third', sign('third', 'event-c')), 429);
  clock.advance(minute);
  assert.equal(await post('third', sign('third', 'event-c')), 202);
  await settled();
  assert.equal(f.claude.sessions.length, 3);
});

it('FR-ORG-06 摘要签的是原始字节，拒绝坏签名、过期、压缩、非 UTF-8、超限和来自页面的投递', async t => {
  const { f, sign, post, active, clock, list, settled, url } = await webhookHost(t);
  const text = '原始字节\n';
  assert.equal(await post(text, {}), 401);
  assert.equal(await post(text.trim(), sign(text)), 401);
  assert.equal(await post(text, sign(text, 'e', clock.now() - 300001)), 401);
  assert.equal(await post(text, sign(text, 'e', clock.now() + 300001)), 401);
  assert.equal(await post(text, { ...sign(text), 'x-ruddan-signature': 'é'.repeat(64) }), 401);
  assert.equal(await post(text, { ...sign(text), 'content-encoding': 'gzip' }), 415);
  assert.equal(await post(text, { ...sign(text), origin: new URL(url).origin }), 403);
  assert.equal(await post(text, sign(text), active.hookPath + '?foo=1'), 404);
  assert.equal(await post(text, sign(text), active.hookPath, 'GET'), 405);
  assert.equal(await post(Buffer.from([255]), {}), 400);
  assert.equal(await post('x'.repeat(65537), {}), 413);
  assert.equal(list().runs.length, 0);
  const long = 'x'.repeat(8191) + '🌏' + 'x'.repeat(57341);
  assert.equal(Buffer.byteLength(long), 65536);
  assert.equal(await post(long, sign(long)), 202);
  await settled();
  const external = JSON.parse(f.claude.sessions[0]!.received[0]!.split('\n').at(-1)!);
  assert.equal(external.text.length, 8191);
  assert.ok(external.untrusted && external.truncated);
});

it('FR-ORG-06 每条规则独立去重，未签名只收带事件号的本机请求，禁用或移除立即失效', async t => {
  const unsigned = { ...when, signed: false };
  const { f, post, active, list, settled, set, save } = await webhookHost(t, { when: unsigned });
  const id = { 'x-ruddan-event-id': 'local-12' };
  assert.equal(await post('x', {}), 403);
  assert.equal(await post('x', { ...id, 'x-forwarded-for': 'test' }), 403);
  assert.equal(await post('x', id), 202);
  assert.equal(await post('next', id), 200);
  const second = await set(await save({ when: unsigned }), true);
  assert.equal(await post('x', id, second.hookPath), 202);
  await settled();
  assert.equal(list().runs.length, 2);
  assert.equal(f.claude.sessions.length, 2);
  await set(active, false);
  await f.call('trigger.remove', revision(second));
  assert.equal(await post('y', id), 404);
  assert.equal(await post('y', id, second.hookPath), 404);
  assert.equal(list().rules.length, 1);
});

it('FR-ORG-06 密钥不记入数据库或列表，编辑轮换地址，密钥缺失时绝不降级为无签名', async t => {
  const { f, post, active, sign, secret, set, save, rule, list, settled } = await webhookHost(t);
  const dir = join(f.dir, 'host', 'hook-credentials');
  const file = join(dir, readdirSync(dir)[0]!);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file,'utf8'), secret);
  assert.ok(!JSON.stringify(list()).includes(secret));
  for (const table of ['trigger_rules','trigger_changes']) {
    assert.ok(!JSON.stringify(f.app.orchestrator.store.db.raw.prepare('SELECT * FROM ' + table).all()).includes(secret));
  }
  const preserved = await save({ when, name: '更新名称' }, undefined, active);
  assert.notEqual(preserved.hookPath, active.hookPath);
  assert.equal(preserved.keyReady, true);
  assert.equal(preserved.enabled, false);
  assert.equal(await post('x', sign('x')), 404);
  const newKey = randomUUID();
  const command = { commandId: randomUUID(), edit: revision(preserved), rule: { ...rule, when }, secret: newKey };
  const { trigger } = await f.call('trigger.save', command);
  assert.equal((await f.call('trigger.save', command)).trigger.id, trigger.id);
  await assert.rejects(f.call('trigger.save', { ...command, secret }), { code: 'conflict' });
  const updated = await set(trigger, true);
  assert.equal(await post('x', sign('x'), updated.hookPath), 401);
  const ok = sign('x', 'new', undefined, newKey);
  assert.equal(await post('x', ok, updated.hookPath), 202);
  await settled();
  assert.equal(readdirSync(dir).length, 1);
  unlinkSync(join(dir, readdirSync(dir)[0]!));
  assert.equal(list().rules[0]?.keyReady, false);
  assert.equal(await post('x', ok, updated.hookPath), 503);
  const paused = await set(updated, false);
  await assert.rejects(set(paused, true), { code: 'invalid_params' });
  assert.equal(f.claude.sessions.length, 1);
});

it('FR-ORG-06 停用后重新启用不会接走旧连接的尾段，分块请求仍受字节上限约束', async t => {
  const { f, url, active, set, list } = await webhookHost(t, { when: { ...when, signed: false } });
  const service = f.app.ctx.triggers;
  const probe = t.mock.method(service, 'hookRevision');
  const send = (id: string) => {
    const req = request(url, { method: 'POST', headers: { 'X-Ruddan-Event-Id': id } });
    const result = new Promise<number>((resolve,reject) => {
      req.on('response', res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject);
    });
    req.write('1');
    return { req, result };
  };
  const first = send('old');
  try {
    await waitFor(() => probe.mock.callCount() > 0, '接收第一段');
    await set(await set(active, false), true);
  } finally { first.req.end('2'); }
  assert.equal(await first.result, 404);
  const second = send('large');
  second.req.end('a'.repeat(65536));
  assert.equal(await second.result, 413);
  assert.equal(list().runs.length, 0);
});

const approvalStage = { kind: 'approval', prompt: '人工核对后继续' } as const;

it('FR-ORG-06 从只有十分钟回执的旧库升级，保留执行中的派活身份，删除规则后释放', async t => {
  const { f, clock, list, sign, post, restart, active } = await webhookHost(t, { steps: [approvalStage] });
  const event = 'pre-upgrade';
  const body = '确认投递内容';
  assert.equal(await post(body, sign(body, event)), 202);
  await waitFor(() => list().runs[0]?.flow?.pending?.kind === 'approval', '原流程等待中');
  const runId = list().runs[0]!.id;
  // 将当前临时库还原成 v1。只保留旧版已记录的时间、规则和回执。
  f.app.orchestrator.store.db.raw.exec(`
    DROP TRIGGER remember_uncertain_webhook;
    DROP TABLE trigger_uncertain_events;
    DROP TABLE trigger_event_runs;
    UPDATE schema_modules SET version=1 WHERE name='triggers';
  `);
  await restart();
  clock.advance(11 * minute);
  f.app.ctx.triggers.repo.prune(clock.now());
  const db = f.app.orchestrator.store.db.raw;
  assert.equal(db.prepare('SELECT 1 FROM trigger_seen').get(), undefined);
  const rows = db.prepare('SELECT * FROM trigger_event_runs').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.runId, runId);
  assert.equal(JSON.stringify(rows).includes(event), false);
  assert.equal(JSON.stringify(rows).includes(body), false);
  assert.equal(await post(body, sign(body, event)), 200);
  assert.deepEqual(list().runs.map(r => r.id), [runId]);
  await f.call('trigger.remove', revision(active));
  assert.equal(db.prepare('SELECT 1 FROM trigger_event_runs').get(), undefined);
  assert.equal(await post(body, sign(body, event)), 404);
});

it('FR-ORG-06/09 同一 Webhook 等待人工确认超过十分钟，重新签名、重启后仍只有原流程', async t => {
  const { f, clock, list, sign, post, restart } = await webhookHost(t, { steps: [approvalStage] });
  const body = '长期运行';
  assert.equal(await post(body, sign(body)), 202);
  await waitFor(() => list().runs[0]?.flow?.pending?.kind === 'approval', '原任务进入人工确认');
  const first = list().runs[0]!;
  clock.advance(11 * minute);
  await restart();
  assert.equal(await post(body, sign(body)), 200);
  assert.equal(await post('更新外部资料', sign('更新外部资料')), 200);
  assert.deepEqual(list().runs.map(run => run.id), [first.id]);
  assert.equal(f.claude.sessions.length, 1);
  const current = list().runs[0]!;
  await f.call('trigger.decide', { runId: first.id, token: current.flow!.pending!.token, decision: 'deny' });
  // 确定结束后，同一标识恢复原有的十分钟窗口。
  clock.advance(11 * minute);
  assert.equal(await post(body, sign(body)), 202);
  await waitFor(() => f.claude.sessions.length === 2, '新流程启动');
  assert.equal(list().runs.length, 2);
});

it('FR-ORG-06 两个同毫秒的事件按各自状态去重，定时清理后不能用另一个事件的结束代替原流程', async t => {
  const { f, clock, list, sign, post } = await webhookHost(t, { steps: [approvalStage] });
  for (const id of ['same-time-a', 'same-time-b']) assert.equal(await post(id, sign(id, id)), 202);
  await waitFor(() => list().runs.length === 2 && list().runs.every(r => r.flow?.pending?.kind === 'approval'), '两项等待');
  const [, first] = list().runs;
  await f.call('trigger.decide', { runId: first!.id, token: first!.flow!.pending!.token, decision: 'deny' });
  clock.advance(11 * minute);
  f.app.ctx.triggers.repo.prune(clock.now());
  assert.equal(await post('new A', sign('new A', 'same-time-a')), 202);
  assert.equal(await post('retry B', sign('retry B', 'same-time-b')), 200);
  assert.equal(list().runs.length, 3);
});

it('FR-ORG-06 已送到驱动但中断的 Webhook 过期重投保留原待核实记录，不替用户重试', async t => {
  const { f, clock, list, sign, post, restart } = await webhookHost(t);
  const original = f.app.orchestrator.execute.bind(f.app.orchestrator);
  t.mock.method(f.app.orchestrator, 'execute', (command: unknown, ctx?: Parameters<typeof original>[1]) =>
    original(command, ctx?.firstMessage ? { ...ctx, firstMessage: { ...ctx.firstMessage, text: 'hang' } } : ctx));
  assert.equal(await post('hang', sign('hang')), 202);
  await waitFor(() => f.claude.sessions[0]?.received[0] === 'write:hang', '消息尚未完成');
  const run = list().runs[0]!;
  clock.advance(11 * minute);
  await restart();
  assert.equal(list().runs[0]?.state, 'unconfirmed');
  assert.equal(await post('hang', sign('hang')), 200);
  assert.deepEqual(list().runs.map(r => r.id), [run.id]);
  assert.equal(f.claude.sessions.length, 1);
});

// 模拟其它定时任务已经占满历史窗口，不需要实际启动一千个智能体。
function fillHistory(db: import('node:sqlite').DatabaseSync, start: number) {
  db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)
    INSERT INTO trigger_runs(id,ruleId,revision,name,kind,scheduledAt,state)
    SELECT 'recent-'||i,'other','old','recent','scheduled',?+i,'skipped' FROM seq`).run(start);
}

for (const step of [1, 2]) {
  it('FR-ORG-06/09 历史清理、重启后，不能重复执行结果待核实的 Webhook 第 ' + step + ' 步', async t => {
    const { f, clock, list, active, sign, post, restart } = await webhookHost(t, step === 1 ? {} : {
      steps: [{ kind: 'agent', driverId: 'codex', prompt: '第二步' }],
    });
    const original = f.app.orchestrator.execute.bind(f.app.orchestrator);
    let calls = 0;
    t.mock.method(f.app.orchestrator, 'execute', (command: unknown, ctx?: Parameters<typeof original>[1]) =>
      original(command, ctx?.firstMessage && ++calls === step
        ? { ...ctx, firstMessage: { ...ctx.firstMessage, text: 'hang' } } : ctx));
    const body = '待核实的外部事件';
    assert.equal(await post(body, sign(body)), 202);
    const driver = step === 1 ? f.claude : f.codex;
    await waitFor(() => driver.sessions[0]?.received[0] === 'write:hang', '选中步骤已实际写入');
    const runId = list().runs[0]!.id;
    await restart();
    assert.equal(list().runs[0]?.state, 'unconfirmed');
    clock.advance(11 * minute);
    const repo = f.app.ctx.triggers.repo;
    if (step === 2) await waitFor(() =>
      repo.db.prepare('SELECT phase FROM trigger_flows WHERE rootId=?').get(runId)?.phase === 'done', '第二步结果落盘');
    fillHistory(repo.db, clock.now());
    repo.prune(clock.now());
    assert.equal(repo.db.prepare('SELECT 1 FROM trigger_runs WHERE id=?').get(runId), undefined);
    assert.equal(repo.db.prepare('SELECT 1 FROM trigger_seen').get(), undefined);
    assert.equal(repo.db.prepare('SELECT 1 FROM trigger_event_runs').get(), undefined);
    const guards = repo.db.prepare('SELECT * FROM trigger_uncertain_events').all();
    assert.equal(guards.length, 1);
    assert.deepEqual(Object.keys(guards[0]!), ['ruleId', 'event']);
    assert.equal(guards[0]!.ruleId, active.id);
    assert.match(String(guards[0]!.event), /^[a-f0-9]{64}$/);
    await restart();
    assert.equal(await post(body, sign(body)), 200, '同一事件应去重');
    assert.equal(driver.sessions.length, 1);
    assert.equal(await post(body, sign(body, 'new-event')), 202, '新事件号可继续派发');
    await waitFor(() => driver.sessions.length === 2, '仅新事件启动一次');
    await f.call('trigger.remove', revision(active));
    assert.equal(f.app.ctx.triggers.repo.db.prepare('SELECT 1 FROM trigger_uncertain_events').get(), undefined);
  });
}

it('FR-ORG-06 升级后在清理时写入失败，仍按规则保护原事件，其他规则及已完成任务可正常启动', async t => {
  const { f, clock, active, post, sign, restart, list, save, set, secret, settled } = await webhookHost(t);
  const body = '同一事件在不同规则下各自处理';
  // 先保留一条已完成记录。只应保护状态待核实的那一条。
  assert.equal(await post(body, sign(body, 'completed')), 202);
  await settled();
  assert.equal(list().runs[0]!.state, 'completed');
  clock.advance(minute);
  const core = f.app.orchestrator;
  const original = core.execute.bind(core);
  t.mock.method(core, 'execute', (command: unknown, ctx?: Parameters<typeof original>[1]) =>
    original(command, ctx?.firstMessage ? { ...ctx, firstMessage: { ...ctx.firstMessage, text: 'hang' } } : ctx));
  assert.equal(await post(body, sign(body)), 202);
  await waitFor(() => f.claude.sessions[1]?.received[0] === 'write:hang', '第二条已尝试写入');
  const pending = list().runs[0]!.id;
  // 还原为仅有事件与运行关联的旧库，再启动当前版本。
  core.store.db.raw.exec(`
    DROP TRIGGER remember_uncertain_webhook;
    DROP TABLE trigger_uncertain_events;
    UPDATE schema_modules SET version=2 WHERE name='triggers';
  `);
  await restart();
  assert.equal(list().runs[0]!.state, 'unconfirmed');
  clock.advance(11 * minute);
  const repo = f.app.ctx.triggers.repo;
  const db = repo.db;
  fillHistory(db, clock.now() - minute);
  db.exec(`CREATE TEMP TRIGGER cannot_save BEFORE INSERT ON trigger_uncertain_events
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  assert.throws(() => repo.prune(clock.now()), /simulated failure/);
  assert.ok(db.prepare('SELECT 1 FROM trigger_runs WHERE id=?').get(pending));
  assert.equal(await post(body, sign(body)), 200);
  db.exec('DROP TRIGGER cannot_save');
  repo.prune(clock.now());
  assert.equal(db.prepare('SELECT count(*) AS n FROM trigger_uncertain_events').get()?.n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM trigger_runs').get()?.n, 1000);
  await restart();
  const same = await set(await save({ when }, secret), true);
  assert.equal(await post(body, sign(body), same.hookPath!), 202, '事件号按规则隔离');
  await settled();
  assert.equal(await post('late', sign('late')), 200, '原事件更新正文仍不得重派');
  assert.equal(await post(body, sign(body, 'completed')), 202, '已完成事件仍按原去重期限处理');
  await settled();
  assert.equal(f.claude.sessions.length, 4);
  await f.call('trigger.remove', revision(active));
  assert.equal(f.app.ctx.triggers.repo.db.prepare('SELECT 1 FROM trigger_uncertain_events').get(), undefined);
});
