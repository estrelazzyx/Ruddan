import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type { BoardLane, MoveBoardCard, ThreadBoardView } from '@marina/contracts';
import { EventConnection } from '../src/connection.ts';
import { waitFor } from './helpers.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';

const move = (view: ThreadBoardView, threadId: string, lane: BoardLane|'auto', beforeThreadId?: string): MoveBoardCard =>
  ({commandId:randomUUID(), expectedVersion:view.version, threadId, lane, ...(beforeThreadId ? {beforeThreadId} : {})});
const ids = (view: ThreadBoardView, lane: BoardLane) => view.cards.filter(c => c.lane === lane).map(c=>c.threadId);

it('FR-ORG-04 排序和跨列安排可持久化，不改变真实会话或时间线，重放不会复原旧排序',async t => {
  const h = await jobHost(t);
  const a = await h.create(), b = await h.create(), c = await h.create();
  const before = await h.call('thread.board',{});
  assert.equal(before.cards.length,3);
  const selected = move(before,c.id,'todo',a.id);
  const sorted = await h.call('thread.moveCard',selected);
  assert.equal(ids(sorted,'todo').indexOf(c.id)+1,ids(sorted,'todo').indexOf(a.id));
  const moving = move(sorted,b.id,'doing');
  const moved = await h.call('thread.moveCard',moving);
  assert.deepEqual(ids(moved,'doing'),[b.id]);
  assert.equal(moved.cards.find(card=>card.threadId === b.id)!.automatic,'todo');
  assert.deepEqual(await h.call('thread.moveCard',selected),moved);
  assert.equal(h.app.orchestrator.getThread(b.id)?.lastSeq,b.lastSeq);
  assert.equal(h.claude.sessions.length,0);
  await h.restart();
  assert.deepEqual(await h.call('thread.board',{}),moved);
  assert.deepEqual(await h.call('thread.moveCard',moving),moved);
  const restored = await h.call('thread.moveCard',move(moved,b.id,'auto'));
  assert.equal(ids(restored,'todo').length,3);
});

it('FR-ORG-04 并发操作、错误目标和相反的重复提交均不得覆盖原结果', async t=>{
  const h = await jobHost(t);
  const a=await h.create(), b=await h.create();
  const view = await h.call('thread.board',{});
  const first = move(view,a.id,'review');
  const next = await h.call('thread.moveCard', first);
  await assert.rejects(h.call('thread.moveCard',move(view,b.id,'doing')),{code:'conflict'});
  await assert.rejects(h.call('thread.moveCard',{...first,lane:'todo'}),{code:'conflict'});
  for (const id of [a.id,b.id,'no-card']) {
    await assert.rejects(h.call('thread.moveCard',move(next,b.id,'todo',id)),{code:'invalid_params'});
  }
  await assert.rejects(h.raw('thread.moveCard',{...first,lane:'delete'}),{code:'invalid_params'});
  await assert.rejects(h.raw('thread.board',{archived:'false'}),{code:'invalid_params'});
  assert.deepEqual(await h.call('thread.board',{}),next);
});

it('FR-ORG-04 访客看不到其他卡片，观察者不可移动，正常设备收到一次变更且能退订',async t=>{
  const h=await jobHost(t);
  const {id} = await h.create();
  const guest = {...local,restrictToThread:id};
  const reader = {...local,scopes:['thread:read'] as const};
  const seen: unknown[]=[], hidden: unknown[]=[];
  const conn = new EventConnection(h.app.orchestrator,m=>seen.push(m),reader);
  const single = new EventConnection(h.app.orchestrator,m=>hidden.push(m),guest);
  t.after(()=>{conn.dispose(); single.dispose();});
  await assert.rejects(h.call('thread.board',{},guest),{code:'permission_denied'});
  const view=await h.call('thread.board',{},reader);
  const request=move(view,id,'doing');
  await assert.rejects(h.call('thread.moveCard',request,reader),{code:'permission_denied'});
  await assert.rejects(h.call('thread.moveCard',request,guest),{code:'permission_denied'});
  await h.call('thread.moveCard',request);
  const result=await h.call('thread.moveCard',request);
  assert.deepEqual(seen,[{method:'event',params:{type:'thread.boardChanged'}}]);
  conn.dispose();
  await h.call('thread.moveCard',move(result,id,'todo'));
  assert.equal(seen.length,1);
  assert.deepEqual(hidden,[]);
});

it('FR-ORG-04 手动移动不能伪造就绪或合并，验证过期能退回待审查，归档只读', async t=>{
  const h=await jobHost(t);
  const {id}=await h.create();
  const {store}=h.app.orchestrator;
  const board=()=>h.call('thread.board',{});
  for (const lane of ['ready','merged'] as const) {
    await assert.rejects(h.call('thread.moveCard',move(await board(),id,lane)),{code:'conflict'});
  }
  const check=async (lane: BoardLane)=>assert.deepEqual(ids(await board(),lane),[id]);
  store.transaction(tx=>tx.updateThreadState(id,'idle','verify:running',Date.now()));
  await check('doing');
  store.transaction(tx=>tx.updateThreadState(id,'ready','verify:missing',Date.now()));
  await check('review');
  store.transaction(tx=>tx.updateThreadState(id,'ready','verify:passed',Date.now()));
  await check('ready');
  await assert.rejects(h.call('thread.moveCard',move(await board(),id,'review')),{code:'conflict'});
  store.transaction(tx=>tx.updateThreadState(id,'readyUnverified','verify:expired',Date.now()));
  await check('review');
  store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(id,JSON.stringify({state:'merged'}));
  await check('merged');
  store.transaction(tx=>tx.setArchived(id,true,Date.now()));
  assert.equal((await board()).cards.length,0);
  assert.deepEqual(ids(await h.call('thread.board',{archived:true}),'merged'),[id]);
  await assert.rejects(h.call('thread.moveCard',move(await board(),id,'todo')),{code:'not_found'});
});

it('FR-ORG-01 看板识别独立工作树的真实子对话与完成状态，无须逐卡读取历史',async t=>{
  const h=await jobHost(t);
  const {id}=await h.create();
  const {task}=await h.call('delegation.create',{threadId:id,commandId:randomUUID(),
    driverId:'codex',worktree:'new',prompt:'复核这个变更'});
  await waitFor(()=>h.app.orchestrator.delegation!.list(id).tasks[0]?.state === 'completed','子任务完成');
  const result=(await h.call('delegation.list',{threadId:id})).tasks[0]!;
  const get=t.mock.method(h.app.orchestrator.store,'getThread');
  const {cards}=await h.call('thread.board',{});
  assert.equal(get.mock.callCount(),0);
  assert.equal(cards.length,2);
  const child=cards.find(c=>c.threadId===result.childThreadId)!;
  assert.deepEqual(child.delegation,{parentThreadId:id,taskId:task.taskId,state:'completed'});
  assert.equal(child.lane,'review');
  assert.equal(h.app.orchestrator.getThread(child.threadId)?.workspace,'worktree');
  assert.ok(!JSON.stringify(cards).includes('复核这个变更'));
});

it('FR-ORG-04 一轮真实消息接管卡片，清除旧手动安排，即使状态随后恢复为空闲',async t=>{
  const h=await jobHost(t);
  const {id}=await h.create();
  const board=()=>h.call('thread.board',{});
  await h.call('thread.moveCard',move(await board(),id,'doing'));
  await h.call('thread.send',{threadId:id,clientMessageId:randomUUID(),text:'执行一次'});
  await waitFor(()=>h.app.orchestrator.getThread(id)?.status==='idle','空闲');
  assert.deepEqual(ids(await board(),'review'),[id]);
  h.app.orchestrator.store.transaction(tx=>tx.updateThreadState(id,'idle',null,Date.now()));
  assert.deepEqual(ids(await board(),'todo'),[id]);
});

it('FR-ORG-04 实时正文不逐段失效目录和看板，PR 状态即使没有等待者也能更新',async t=>{
  const h=await jobHost(t);
  const {id}=await h.create();
  const core=h.app.orchestrator;
  const seen: {params:{type:string;seq?:number}}[]=[];
  const conn=new EventConnection(core,event=>seen.push(event as typeof seen[number]),local);
  t.after(()=>conn.dispose());
  conn.catchUp(id);
  conn.follow(id,core.getThread(id)!.lastSeq);
  const initial=await h.call('thread.board',{});
  core.commit(id,Array.from({length:240},(_,i)=>({type:'text.delta' as const,text:String(i)})));
  const count=(type:string)=>seen.filter(e=>e.params.type===type).length;
  assert.equal(count('thread.event'),240);
  assert.equal(count('thread.changed'),0);
  assert.equal(count('thread.boardChanged'),0);
  assert.equal((await h.call('thread.board',{})).version,initial.version);
  core.commit(id,[],{state:'idle',reason:'turn:completed'});
  assert.ok(count('thread.changed')>0);
  core.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(id,JSON.stringify({state:'merged'}));
  core.waits.prChanged(id);
  assert.equal(count('thread.boardChanged'),1);
  assert.equal((await h.call('thread.board',{})).cards[0]?.lane,'merged');
});
