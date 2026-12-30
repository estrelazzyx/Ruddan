import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { TriggerStep } from '@marina/contracts';
import { waitFor } from './helpers.ts';
import { minute, revision, triggerHost } from './trigger-fixture.ts';

const approval = { kind:'approval', prompt:'核对后执行下一步' } as const;
const agent = { kind:'agent', driverId:'codex', prompt:'核对' } as const;

async function queued(t: TestContext, last: TriggerStep[] = []) {
  const fns = await triggerHost(t);
  const { f, set, save, clock, list } = fns;
  const rule = await set(await save({ steps: [approval, agent, ...last] }), true);
  const first = () => list().runs[0]!;
  clock.advance(minute);
  await waitFor(() => first()?.flow?.pending?.kind === 'approval', '到达确认点');
  const action = { runId: first().id, token: first().flow!.pending!.token, decision:'proceed' as const };
  return { ...fns, first, action, rule, submit: () => f.call('trigger.decide', action) };
}

it('FR-ORG-09 确认后但未发送就关闭，再启动一次只投递后续智能体步骤，重启和重试均不会重复执行', async t => {
  const { f, submit, first, clock, set, rule, list } = await queued(t);
  await submit();
  assert.equal(first().state, 'queued');
  assert.equal(f.codex.sessions.length, 0);
  const root = first().id;
  clock.time += 15 * minute;
  await f.restart();
  await waitFor(() => list().runs.find(r => r.id === root)?.state === 'completed', '原流程在重启后完成');
  assert.deepEqual(f.codex.sessions[0]!.received, ['write:核对']);
  await set(rule, false);
  await assert.rejects(submit(), { code:'conflict' });
  await f.restart();
  assert.equal(f.codex.sessions.length, 1);
  assert.equal(list().runs.find(r => r.id === root)?.state, 'completed');
});

it('FR-ORG-09 开始第二位智能体之前只有创建回执，重启后标为待核实，禁止派发到第三位', async t => {
  const { f, submit, first } = await queued(t, [agent]);
  const draft = await f.create();
  await submit();
  const db = f.app.orchestrator.store.db.raw;
  const root = first().id;
  const pending = db.prepare('SELECT runId FROM trigger_flows WHERE rootId=?').get(root)!;
  const id = String(pending.runId);
  const commandId = 'rd-trigger-create-' + id;
  db.prepare("UPDATE trigger_runs SET state='checking',threadId=? WHERE id=?").run(draft.id, id);
  db.prepare('INSERT INTO command_receipts VALUES(?,?)').run(commandId, JSON.stringify({ commandId, ok:true, threadId:draft.id }));
  await f.restart();
  await waitFor(() => first()?.state === 'unconfirmed', '断点未确认');
  assert.equal(f.codex.sessions.length, 0);
  assert.equal(first().flow?.trace.length, 3);
  assert.equal(first().flow?.pending, undefined);
  await assert.rejects(submit(), { code:'conflict' });
});

it('FR-ORG-09 同一规则多次触发时后续对话仍逐项对应原运行，确认不占第二个配额', async t => {
  const { f, list, clock, set, save } = await triggerHost(t);
  await set(await save({ steps:[approval, agent], when:{ kind:'interval', minutes:1, misfire:'catchUp', maxCatchUp:10 } }), true);
  clock.advance(10 * minute);
  await waitFor(() => list().runs.filter(r => r.flow?.pending).length === 10, '首批十项确认', 8000);
  clock.advance(2 * minute);
  await waitFor(() => list().runs.filter(r => r.flow?.pending).length === 12, '十二项各自确认', 5000);
  clock.advance(minute);
  assert.equal(list().runs[0]?.state, 'busy');
  const answer = list().runs.at(-1)!;
  await f.call('trigger.decide', { runId:answer.id, token:answer.flow!.pending!.token, decision:'proceed' });
  await waitFor(() => list().runs.at(-1)?.state === 'completed', '第一个运行完成');
  assert.equal(f.codex.sessions.length, 1);
  assert.equal(list().runs.filter(r => r.flow?.pending).length, 11);
  assert.equal(list().runs.length, 13);
  clock.advance(minute);
  await waitFor(() => list().runs.filter(r => r.flow?.pending).length === 12, '释放的名额能再用');
});

it('FR-ORG-09 人工确认时若原对话已开新回合，未重新核实不可继续', async t => {
  const { f, submit, first } = await queued(t);
  const threadId = first().threadId!;
  await f.call('thread.send', { threadId, clientMessageId:randomUUID(), text:'本机后来又做的工作' });
  await waitFor(() => f.events(threadId).filter(e => e.type === 'turn.end').length === 2, '后续回合已完成');
  await submit();
  assert.equal(first().state, 'unconfirmed');
  assert.equal(f.codex.sessions.length, 0);
});

it('FR-ORG-09 只在后续步骤引用的账号也受保护，停用并删除后不能回落到其他账号', async t => {
  const { f, set, save } = await triggerHost(t);
  const config = { label:'第二步账号', driverId:'codex', program:process.execPath, dataDir:null, args:[], env:{}, maxConcurrentTurns:1 };
  const { instance } = await f.call('provider.saveInstance', { config });
  const active = await set(await save({ steps:[approval, { ...agent, providerInstanceId:instance.id }] }), true);
  await f.restart();
  const version = { id:instance.id, expectedUpdatedAt:instance.updatedAt };
  assert.equal((await f.call('provider.instanceSettings', {})).instances.find(i => i.id === instance.id)?.usedByTrigger, true);
  await assert.rejects(f.call('provider.removeInstance', version), { code:'conflict' });
  const paused = await set(active, false);
  await f.call('provider.removeInstance', version);
  await assert.rejects(set(paused, true), { code:'not_found' });
  await f.call('trigger.remove', revision(paused));
  assert.equal(f.codex.sessions.length, 0);
});

it('FR-ORG-09 工作流的继续和拒绝都不会替人答复智能体的工具审批', async t => {
  const { f, clock, set, save, list } = await triggerHost(t);
  await set(await save({ steps:[approval, { ...agent, prompt:'ask-permission' }, approval] }), true);
  clock.advance(minute);
  await waitFor(() => !!list().runs[0]?.flow?.pending, '本机确认');
  const first = list().runs[0]!;
  const body = { runId: first.id, token:first.flow!.pending!.token, decision:'proceed' as const };
  await f.call('trigger.decide', body);
  await waitFor(() => f.codex.sessions[0]?.received[0] === 'write:ask-permission', '询问工具权限');
  await assert.rejects(f.call('trigger.decide', body), { code:'conflict' });
  assert.equal(list().runs[0]?.flow?.pending, undefined);
  assert.deepEqual(f.codex.sessions[0]!.received, ['write:ask-permission']);
  const thread = list().runs[0]!.threadId!;
  assert.equal(f.app.orchestrator.store.listOpenInboxItems(thread).length, 1);
});
