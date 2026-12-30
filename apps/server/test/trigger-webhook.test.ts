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
