import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { ThreadSummary } from '@marina/contracts';
import { local } from './provider-fixture.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';

function spec(th: ThreadSummary) {
  return { threadId: th.id, title: '同名侧聊', commandId: randomUUID(), driverId: th.driverId,
    instanceId: th.provider.instanceId, model: th.model, effort: th.effort ?? null };
}

it('侧边聊天 · 同名独立、同一次点击重试只创建一条，原会话不自动发送，重启可查', async t => {
  const host = await jobHost(t);
  const parent = await host.create();
  const request = spec(parent);
  const [one, dup] = await Promise.all([host.call('thread.createSide', request), host.call('thread.createSide', request)]);
  assert.equal(one.thread.id, dup.thread.id);
  assert.equal(one.thread.sideOf, parent.id);
  assert.equal(one.thread.mode, 'supervised');
  assert.equal(one.thread.cwd, parent.cwd);
  assert.equal(host.claude.sessions.length, 0);
  const other = await host.create();
  const second = await host.call('thread.createSide', spec(other));
  assert.notEqual(second.thread.id, one.thread.id);
  const msg = { threadId: one.thread.id, text: '只发到小窗', clientMessageId: randomUUID() };
  await host.call('thread.send', msg);
  await host.call('thread.send', msg);
  await waitFor(() => host.claude.sessions.length > 0, '侧聊会话启动');
  assert.deepEqual(host.claude.sessions.flatMap(s => s.received), ['write:只发到小窗']);
  for (const id of [parent.id, other.id, second.thread.id]) {
    assert.ok(host.events(id).every(p => p.type !== 'user.message'));
  }
  await host.restart();
  const list = await host.call('thread.sideChats', { threadId: parent.id });
  assert.deepEqual(list.threads.map(x => x.id), [one.thread.id]);
  assert.equal((await host.call('thread.createSide',request)).thread.id, one.thread.id);
});

it('侧边聊天 · 禁止改目标或未经确认升级为完全访问，访客不能反查，普通只读设备只能看', async t => {
  const h = await jobHost(t);
  const p = await h.create();
  const request = spec(p);
  for (const patch of [{ cwd: h.dir }, { mode: 'fullAccess' }, { command: ['custom'] },
    { model:'changed' }, { effort:'max' }, { instanceId:'unknown' }, {driverId:'codex'}]) {
    await assert.rejects(h.raw('thread.createSide', { ...request, ...patch }));
  }
  const viewer = { ...local, scopes: ['thread:read'] as const };
  await assert.rejects(h.call('thread.createSide', request, viewer));
  const { thread: side } = await h.call('thread.createSide', request);
  const list = await h.call('thread.sideChats', {threadId:p.id}, viewer);
  assert.equal(list.canCreate, false);
  assert.deepEqual(list.threads.map(x => x.id), [side.id]);
  await assert.rejects(h.call('thread.createSide', spec(side)));
  await assert.rejects(h.call('thread.sideChats', {threadId:p.id}, { ...local, restrictToThread: p.id }));
  const guest = { ...local, restrictToThread: side.id };
  assert.ok(!(await h.call('thread.get', {threadId:side.id}, guest)).thread.sideOf);
  assert.ok((await h.call('thread.list', {}, guest)).threads.every(x => x.id === side.id && !x.sideOf));
  assert.equal((await h.call('thread.get', {threadId:side.id})).thread.sideOf, p.id);
});

it('侧边聊天 · 归档时一起关闭，仅恢复原先活跃的侧聊', async t => {
  const h = await jobHost(t);
  const p = await h.create();
  const { thread: a } = await h.call('thread.createSide', spec(p));
  const { thread: b } = await h.call('thread.createSide', spec(p));
  await h.call('thread.archive', {threadId:a.id});
  await h.call('thread.archive', {threadId:p.id});
  assert.equal((await h.call('thread.get',{threadId:b.id})).thread.isArchived,true);
  await assert.rejects(h.call('thread.archive', {threadId:b.id,archived:false}));
  await assert.rejects(h.call('thread.createSide', spec(p)));
  await h.call('thread.archive', {threadId:p.id,archived:false});
  assert.deepEqual((await h.call('thread.sideChats',{threadId:p.id})).threads.map(t => t.id),[b.id]);
});

it('侧边聊天 · 解析程序时归档父对话，提交前重新核对，不留孤立子对话', async t => {
  const h = await jobHost(t);
  const p = await h.create();
  const pause = h.pauseNextLaunch();
  const outcome = assert.rejects(h.call('thread.createSide', spec(p)));
  try {
    await waitFor(pause.entered, '等待程序解析');
    await h.call('thread.archive',{threadId:p.id});
  } finally { pause.release(); }
  await outcome;
  assert.equal(h.app.orchestrator.listThreads(true).length, 1);
});

it('主子关系 · 仅完整授权会话可见父标识，侧聊不得绕开委派边界', async t => {
  const h = await jobHost(t);
  const p = await h.create();
  const {task} = await h.call('delegation.create',{threadId:p.id,driverId:'codex',prompt:'完成测试',commandId:randomUUID()});
  const threadId = task.childThreadId!;
  const child = (await h.call('thread.get', {threadId})).thread;
  assert.equal(child.delegatedFrom, p.id);
  assert.equal((await h.call('thread.list', {})).threads.find(x => x.id === threadId)?.delegatedFrom,p.id);
  const guest = { ...local, restrictToThread:threadId };
  assert.ok(!(await h.call('thread.get',{threadId},guest)).thread.delegatedFrom);
  assert.ok((await h.call('thread.list',{},guest)).threads.every(t => !t.delegatedFrom));
  await assert.rejects(h.call('thread.createSide', spec(child)));
});

it('侧聊按明确选择创建，已有和新建聊天各自独立，权限不会反向传给主对话', async t => {
  const h = await jobHost(t);
  const p = await h.create();
  assert.equal((await h.call('thread.sideChats', {threadId:p.id})).canChooseMode, true);
  for (const mode of ['supervised','autoAcceptEdits','auto','fullAccess'] as const) {
    const choice = { ...spec(p), mode, ...(mode === 'fullAccess' && { confirmFullAccess:true as const }) };
    const { thread } = await h.call('thread.createSide', choice);
    assert.equal(thread.mode,mode);
    assert.equal((await h.call('thread.createSide', choice)).thread.id,thread.id);
    await h.call('thread.setMode', {threadId:thread.id,mode:'supervised'});
    if (mode !== 'supervised') await assert.rejects(h.call('thread.createSide',choice));
    assert.equal((await h.call('thread.get', {threadId:p.id})).thread.mode,p.mode);
  }
  await h.call('thread.setMode', {threadId:p.id,mode:'fullAccess'});
  const next = (await h.call('thread.createSide',spec(p))).thread;
  assert.equal(next.mode,'supervised');
  await h.call('thread.setMode', {threadId:next.id,mode:'autoAcceptEdits'});
  await h.restart();
  assert.equal((await h.call('thread.get', {threadId:next.id})).thread.mode,'autoAcceptEdits');
  assert.equal((await h.call('thread.get', {threadId:p.id})).thread.mode,'fullAccess');
  assert.deepEqual((await h.call('thread.sideChats', {threadId:p.id})).threads.map(x=>x.mode).sort(),
    ['autoAcceptEdits','supervised','supervised','supervised','supervised']);
});

it('不支持的侧聊模式、伪造确认或无权限客户端均不创建',async t => {
  const h = await jobHost(t);
  const p = await h.create();
  for (const patch of [{mode:'invalid'}, {mode:null}, {mode:'fullAccess', confirmFullAccess:1}, {mode:'auto', confirmFullAccess:true}]) {
    await assert.rejects(h.raw('thread.createSide',{...spec(p),...patch}));
  }
  const viewer = {...local,scopes:['thread:read'] as const};
  assert.equal((await h.call('thread.sideChats', {threadId:p.id},viewer)).canChooseMode,false);
  await assert.rejects(h.call('thread.createSide',{...spec(p),mode:'fullAccess',confirmFullAccess:true},viewer));
  assert.equal((await h.call('thread.sideChats',{threadId:p.id})).threads.length,0);
});

it('侧边聊天 · 可独立指定智能体、模型和强度，主对话身份仍要一致，不能夹带命令', async t => {
  const h = await jobHost(t, {}, [], ['codex','claude']);
  const p = await h.create();
  const before = spec(p);
  const agent = { driverId:'codex', instanceId:null, model:'gpt-5.5', effort:'high' };
  const request = { ...before, agent };
  const { canChooseAgent } = await h.call('thread.sideChats',{threadId:p.id});
  assert.equal(canChooseAgent,true);
  for (const extra of [{effort:'deep'}, {driverId:'fake'}, {command:['anything']}, {instanceId:'missing'},
    {cwd:h.dir}, {mode:'fullAccess'}, {model:['fake']}, {instanceId:''}, {model:'-bad'}]) {
    await assert.rejects(h.raw('thread.createSide',{...request,agent:{...agent,...extra}}));
  }
  const viewer = { ...local, scopes: ['thread:read'] as const };
  assert.equal((await h.call('thread.sideChats',{threadId:p.id}, viewer)).canChooseAgent,false);
  await assert.rejects(h.call('thread.createSide', request, viewer));
  const basic = { ...local, scopes: ['thread:read','thread:write','terminal:operate'] as const };
  assert.equal((await h.call('thread.sideChats',{threadId:p.id}, basic)).canChooseAgent,false);
  await assert.rejects(h.call('thread.createSide', request, basic));
  await assert.rejects(h.call('thread.createSide', {...request, driverId:'codex'}));
  assert.equal((await h.call('thread.sideChats',{threadId:p.id})).threads.length,0);
  const {thread} = await h.call('thread.createSide',request);
  assert.equal(thread.mode,'supervised');
  assert.equal(thread.driverId,agent.driverId);
  assert.equal(thread.model,agent.model);
  assert.equal(thread.effort,agent.effort);
  assert.equal(thread.cwd,p.cwd);
  assert.equal((await h.call('thread.createSide',request)).thread.id,thread.id);
  await assert.rejects(h.call('thread.createSide',{...request,agent:{...agent,effort:'low'}}), {code:'conflict'});
  await assert.rejects(h.call('thread.createSide',before), {code:'conflict'});
  assert.equal(h.codex.sessions.length,0);
  await h.call('thread.send',{threadId:thread.id, text:'独立侧聊', clientMessageId:randomUUID()});
  await waitFor(()=>h.codex.sessions.length===1,'启动所选模型');
  assert.equal(h.codex.sessions[0]?.input.model,agent.model);
  assert.equal(h.claude.sessions.length,0);
  const {thread:original} = await h.call('thread.get',{threadId:p.id});
  assert.deepEqual([original.driverId, original.model, original.effort],[p.driverId,p.model,p.effort]);
  await h.restart();
  const stored = (await h.call('thread.sideChats',{threadId:p.id})).threads;
  assert.deepEqual(stored.map(c=>[c.driverId,c.model,c.effort]),[['codex',agent.model,agent.effort]]);
});
