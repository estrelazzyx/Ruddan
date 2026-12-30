/** 本机临时 Git + 假驱动。远端用同目录内的裸仓，绝不联系代码托管服务。 */
import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/workspace/test-helpers.ts';
import { winnerWorkspaceVersion } from '../src/race/winner-workspace.ts';
import { waitFor } from './helpers.ts';
import { FakeSession } from './fake-adapter.ts';
import { jobHost } from './job-host.ts';
import { local } from './provider-fixture.ts';
import { cancelWinner, planWinner, publishWinner, recoverWinner } from '../src/race/publish.ts';
import { listAudit } from '../src/permissions/audit.ts';
import type { RacePublication } from '@marina/contracts';

const read = (repo: string, ...args: string[]) => git(repo, args).trim();
const ref = (repo: string, name = 'HEAD') => read(repo, 'rev-parse', '--verify', name);
const mod = (repo: string, value = 'answer = 40 + 2\n') => writeFileSync(join(repo, 'src/a.js'), value);

async function candidate(t: TestContext, how: 'dirty' | 'committed' | 'mixed' | 'history' = 'dirty') {
  const host = await jobHost(t);
  const parent = await host.create();
  const { repo } = host;
  const base = ref(repo);
  const raceId = randomUUID().replaceAll('-', '');
  const write = FakeSession.prototype.write;
  t.mock.method(FakeSession.prototype, 'write', function (this: FakeSession, ...args: Parameters<typeof write>) {
    const root = this.input.cwd!;
    assert.notEqual(root, repo);
    if (how === 'history') {
      mod(root, 'discarded detail\n');
      git(root, ['commit', '-am', 'discarded']);
    }
    mod(root);
    writeFileSync(join(root, 'new file.txt'), 'new\n');
    if (how !== 'dirty') {
      git(root, ['add','--','.']);
      git(root, ['commit','-m','change']);
      if (how === 'mixed') {
        mod(root, 'answer = 41 + 1\n');
        git(root, ['add','--','src/a.js']);
        mod(root);
        rmSync(join(root,'README.md'));
      }
    }
    return write.apply(this, args);
  });
  const task = (await host.call('delegation.create', { threadId:parent.id,commandId:randomUUID(),driverId:'codex',
    worktree:'new',prompt:'return the answer',title:'winner' })).task;
  const current = () => host.app.orchestrator.delegation!.list(parent.id).tasks.find(j => j.taskId === task.taskId)!;
  await waitFor(() => current()?.state === 'completed', '候选智能体完成并保存本回合');
  const childThreadId = current().childThreadId!;
  const child = host.app.orchestrator.getThread(childThreadId)!;
  const cwd = child.cwd;
  const head = ref(cwd);
  const tree = String(host.app.orchestrator.store.db.raw.prepare('SELECT end_tree FROM review_turn WHERE thread_id=?').get(childThreadId)?.end_tree);
  const live = () => winnerWorkspaceVersion(host.app.ctx, childThreadId, head, tree);
  const version = await live();
  assert.ok(version,'结束时的工作树和回合树一致');
  const snapshot = { childThreadId, head, tree, base, taskId:task.taskId, branch:child.branch!, version };
  const scope = { threadId:parent.id, raceId };
  const inspect = async (taskId:string) => { assert.equal(taskId,task.taskId); return snapshot; };
  const input = { ...scope, taskId:task.taskId, expectedVersion:version };
  const bare = join(host.dir, 'bare.git');
  git(repo,['init','--bare','-q',bare]);
  git(repo,['remote','add','origin',bare]);
  return { host, cwd, repo, bare, childThreadId, scope, snapshot, inspect, live, input };
}

it('FR-ORG-12 现场核对包含未暂存、未跟踪、索引、目录身份和实际分支，不改动用户索引', async t => {
  const {cwd,live,snapshot} = await candidate(t);
  const index = join(read(cwd,'rev-parse','--absolute-git-dir'),'index');
  const initial = readFileSync(index);
  assert.equal(await live(),snapshot.version);
  assert.deepEqual(readFileSync(index),initial);
  mod(cwd, 'answer = 40 - 2\n');
  assert.equal(await live(),null,'同增删行数不同内容');
  mod(cwd);
  writeFileSync(join(cwd,'new file.txt'),'old\n');
  assert.equal(await live(),null,'同长度未跟踪文件变化');
  writeFileSync(join(cwd,'new file.txt'),'new\n');
  writeFileSync(join(cwd,'other.txt'),'unseen');
  assert.equal(await live(),null,'比较以后新增的文件');
  rmSync(join(cwd,'other.txt'));
  git(cwd,['add','--','src/a.js']);
  const staged = await live();
  assert.ok(staged);
  assert.notEqual(staged,snapshot.version,'只动暂存区也要重新预览');
  git(cwd,['update-index','--assume-unchanged','src/a.js']);
  assert.equal(await live(),null);
  git(cwd,['update-index','--no-assume-unchanged','src/a.js']);
  git(cwd,['switch','-q','-c','another-branch']);
  assert.equal(await live(),null,'同一提交切换到另一分支');
});

type Fixture = Awaited<ReturnType<typeof candidate>>;

function actions(f: Fixture) {
  const publications: RacePublication[] = [];
  const display = async (remote?:string) => planWinner(f.host.app.ctx,local,
    { ...f.input, ...(remote ? {remote} : {}) },f.inspect);
  const approve = async (ticket:string) => publishWinner(f.host.app.ctx,local,{...f.scope,ticket},f.inspect,
    p => { publications.push(p); });
  const recover = () => recoverWinner(f.host.app.ctx,f.scope.threadId,f.scope.raceId);
  return {display,approve,publications,recover};
}

const absent = (repo:string, branch:string) => assert.equal(read(repo,'branch','--list',branch),'');
const audit = (f:Fixture) => listAudit(f.host.app.orchestrator.store.db,f.scope.threadId)
  .filter(a => a.requestId === 'race:' + f.scope.raceId);
const hook = (repo:string, filename:string, body:string) => {
  const path = join(repo,'.git','hooks',filename);
  writeFileSync(path,'#!/bin/sh\n' + body + '\n');
  chmodSync(path,0o755);
  return path;
};

for (const how of ['dirty','mixed','committed','history'] as const) {
  it('FR-ORG-12 只发布获选回合最终树，保留原工作区、索引和共同起点 · ' + how, async t => {
    const f = await candidate(t,how);
    const { repo,cwd,bare,snapshot } = f;
    const {display,approve,publications,recover} = actions(f);
    const index = join(read(cwd,'rev-parse','--absolute-git-dir'),'index');
    const previous = readFileSync(index);
    const state = read(cwd,'--no-optional-locks','status','--porcelain');
    const plan = await display();
    assert.equal(plan.sourceHead,snapshot.head);
    assert.equal(plan.includesUncommitted,how === 'dirty' || how === 'mixed');
    assert.equal(plan.head === snapshot.head,how === 'committed');
    assert.equal(plan.remote,undefined);
    assert.equal(plan.destination,undefined);
    absent(repo,plan.branch);
    assert.equal(recover(),undefined);
    const [first,second] = await Promise.allSettled([approve(plan.ticket),approve(plan.ticket)]);
    assert.equal(first.status,'fulfilled');
    assert.equal(second.status,'rejected');
    assert.equal(publications.length,1);
    const pub = publications[0]!;
    assert.equal(pub.taskId,snapshot.taskId);
    assert.equal(pub.head,plan.head);
    assert.equal(pub.branch,plan.branch);
    assert.equal(pub.remote,undefined);
    assert.equal(ref(repo,plan.branch),plan.head);
    assert.equal(ref(repo,plan.branch+'^{tree}'),snapshot.tree);
    assert.equal(ref(repo,plan.branch+'^'),snapshot.base);
    assert.equal(read(repo,'rev-list','--count',snapshot.base+'..'+plan.branch),'1');
    assert.equal(read(repo,'show',plan.branch+':src/a.js'),'answer = 40 + 2');
    assert.equal(read(repo,'show',plan.branch+':new file.txt'),'new');
    assert.equal(read(repo,'ls-tree','--name-only',plan.branch,'--','README.md'),how==='mixed'?'':'README.md');
    assert.equal(ref(repo),snapshot.base);
    assert.equal(read(repo,'status','--porcelain'),'');
    assert.equal(ref(cwd),snapshot.head);
    assert.equal(read(cwd,'--no-optional-locks','status','--porcelain'),state);
    assert.deepEqual(readFileSync(index),previous);
    absent(bare,plan.branch);
    assert.deepEqual(recover(),pub);
    assert.equal(audit(f).length,1);
    await assert.rejects(display(),{ code:'conflict' });
    await f.host.restart();
    assert.deepEqual(recover(),pub);
    await assert.rejects(approve(plan.ticket),{code:'confirmation_required'});
    assert.equal(publications.length,1);
  });
}

it('FR-ORG-12 发布确认绑定本机、父对话和竞速，一次性且超时、取消和重启作废', async t => {
  const f = await candidate(t);
  const {display,approve,publications,recover} = actions(f);
  const {ctx} = f.host.app;
  let now = ctx.orchestrator.now();
  t.mock.method(ctx.orchestrator,'now',() => now);
  const first = await display();
  const raw = {...f.scope,ticket:first.ticket};
  for (const conn of [{...local,sessionId:'paired'},{...local,restrictToThread:f.scope.threadId},
    {...local,transport:{source:'127.0.0.1',facts:{loopback:true,tls:false}}},{...local,scopes:[]}]) {
    await assert.rejects(planWinner(ctx,conn,f.input,f.inspect),{code:'permission_denied'});
    await assert.rejects(publishWinner(ctx,conn,raw,f.inspect,() => assert.fail('不应保存发布记录')),{code:'permission_denied'});
    assert.throws(() => cancelWinner(ctx,conn,raw),{code:'permission_denied'});
  }
  assert.throws(() => cancelWinner(ctx,local,{...raw,threadId:'different'}),{code:'confirmation_required'});
  assert.throws(() => cancelWinner(ctx,local,{...raw,branch:'main'}),{code:'invalid_params'});
  cancelWinner(ctx,local,raw);
  assert.equal(audit(f)[0]?.action,'denied');
  await assert.rejects(approve(first.ticket),{code:'confirmation_required'});
  const one = await display(), two = await display();
  await assert.rejects(approve(one.ticket),{code:'confirmation_required'});
  now = two.expiresAt;
  await assert.rejects(approve(two.ticket),{code:'confirmation_required'});
  const last = await display();
  await f.host.restart();
  await assert.rejects(approve(last.ticket),{code:'confirmation_required'});
  assert.equal(recover(),undefined);
  assert.deepEqual(publications,[]);
  absent(f.repo,last.branch);
});

it('FR-ORG-12 预览后同增删数改动、暂存、HEAD 漂移和同名分支占用均不发布', async t => {
  const f = await candidate(t);
  const {display,approve,publications} = actions(f);
  await assert.rejects(planWinner(f.host.app.ctx,local,{...f.input,expectedVersion:'older'},f.inspect),{code:'conflict'});
  const a = await display();
  mod(f.cwd,'answer = 40 - 2\n');
  await assert.rejects(approve(a.ticket),{code:'conflict'});
  mod(f.cwd);
  const b = await display();
  git(f.cwd,['add','--','src/a.js']);
  await assert.rejects(approve(b.ticket),{code:'conflict'});
  git(f.cwd,['restore','--staged','--','src/a.js']);
  const c = await display();
  git(f.repo,['branch',c.branch,f.snapshot.base]);
  await assert.rejects(approve(c.ticket),{code:'conflict'});
  assert.equal(ref(f.repo,c.branch),f.snapshot.base);
  git(f.repo,['branch','-m',c.branch,'existing']);
  const d = await display();
  git(f.cwd,['commit','--allow-empty','-q','-m','later']);
  await assert.rejects(approve(d.ticket),{code:'conflict'});
  absent(f.repo,d.branch);
  assert.deepEqual(publications,[]);
});

it('FR-ORG-12 明确选择远端时推送到临时裸仓，保留钩子并记录已确认的确切提交', async t => {
  const f = await candidate(t);
  const {display,approve,publications} = actions(f);
  const marker = join(f.host.dir,'push-count');
  const file = hook(f.repo,'pre-push','echo hit >> "' + marker + '"');
  const plan = await display('origin');
  assert.deepEqual(plan.hooks,[file]);
  assert.equal(plan.destination,f.bare);
  absent(f.bare,plan.branch);
  const sent = await approve(plan.ticket);
  assert.equal(sent.remoteState,'sent');
  assert.deepEqual(publications.map(p=>p.remoteState),['uncertain','sent']);
  assert.equal(ref(f.bare,plan.branch),plan.head);
  assert.equal(ref(f.bare,plan.branch+'^{tree}'),f.snapshot.tree);
  assert.equal(read(f.bare,'for-each-ref','--format=%(refname)'),'refs/heads/'+plan.branch);
  assert.equal(audit(f)[0]?.action,'push-confirmed');
  await f.host.restart();
  await assert.rejects(approve(plan.ticket),{code:'confirmation_required'});
  assert.equal(readFileSync(marker,'utf8'),'hit\n');
});

it('FR-ORG-12 不覆盖已存在且可快进的远端分支，保留本地版本并标记远端未确认', async t => {
  const f = await candidate(t);
  const {display,approve,publications} = actions(f);
  const plan = await display('origin');
  git(f.repo,['push','-q','origin','HEAD:refs/heads/'+plan.branch]);
  const result = await approve(plan.ticket);
  assert.equal(ref(f.bare,plan.branch),f.snapshot.base);
  assert.equal(ref(f.repo,plan.branch),plan.head);
  assert.equal(result.remoteState,'uncertain');
  assert.equal(publications.length,1);
  await assert.rejects(approve(plan.ticket),{code:'confirmation_required'});
});

it('FR-ORG-12 远端或钩子变化后重新核对；钩子拒绝后绝不跳过或自动补推', async t => {
  const f = await candidate(t);
  const {display,approve,recover} = actions(f);
  const file = hook(f.repo,'pre-push','exit 0');
  const a = await display('origin');
  writeFileSync(file,'#!/bin/sh\nexit 1\n');
  await assert.rejects(approve(a.ticket),{code:'conflict'});
  const b = await display('origin');
  git(f.repo,['remote','set-url','--push','origin',join(f.host.dir,'other.git')]);
  await assert.rejects(approve(b.ticket),{code:'conflict'});
  absent(f.repo,a.branch);
  git(f.repo,['remote','set-url','--push','origin',f.bare]);
  const c = await display('origin');
  const result = await approve(c.ticket);
  assert.equal(result.remoteState,'uncertain');
  assert.equal(ref(f.repo,c.branch),c.head);
  absent(f.bare,c.branch);
  writeFileSync(file,'#!/bin/sh\nexit 0\n');
  await f.host.restart();
  assert.deepEqual(recover(),result);
  absent(f.bare,c.branch);
});

it('FR-ORG-12 记录回写中断仅恢复精确本地引用，不重推、不接纳更换后的分支', async t => {
  const f = await candidate(t);
  const {display,recover} = actions(f);
  const {ticket,head,branch} = await display('origin');
  await assert.rejects(publishWinner(f.host.app.ctx,local,{...f.scope,ticket},f.inspect,() => {
    throw new Error('simulate interruption after update-ref');
  }),{code:'unavailable'});
  assert.equal(ref(f.repo,branch),head);
  await f.host.restart();
  assert.equal(recover()?.head,head);
  assert.equal(recover()?.remoteState,'uncertain');
  absent(f.bare,branch);
  git(f.repo,['update-ref','refs/heads/'+branch,f.snapshot.base,head]);
  assert.equal(recover(),undefined);
  absent(f.bare,branch);
});


it('FR-ORG-12 核对每个提交目标，预览隐藏地址中的登录信息且不访问远端', async t => {
  const f = await candidate(t);
  const {display,approve} = actions(f);
  await assert.rejects(display('no-such-remote'),{code:'invalid_params'});
  git(f.repo,['remote','set-url','--push','origin','https://demo:fixture@host.invalid/u/demo.git']);
  const a = await display('origin');
  assert.equal(a.destination,'https://host.invalid/u/demo.git');
  assert.doesNotMatch(JSON.stringify(a),/fixture/);
  git(f.repo,['remote','set-url','--push','origin','https://demo:other@host.invalid/u/demo.git']);
  await assert.rejects(approve(a.ticket),{code:'conflict'});
  git(f.repo,['remote','set-url','--add','--push','origin',f.bare]);
  await assert.rejects(display('origin'),{code:'invalid_params'});
  assert.deepEqual(audit(f),[]);
  absent(f.repo,a.branch);
  absent(f.bare,a.branch);
});

it('FR-ORG-12 预览期间候选重试、父线程归档或工作树迁移后不能发布', async t => {
  const f = await candidate(t);
  const {display,approve} = actions(f);
  const a = await display();
  await assert.rejects(publishWinner(f.host.app.ctx,local,{...f.scope,ticket:a.ticket},
    async () => ({...f.snapshot,version:'retry'}), () => assert.fail()),{code:'conflict'});
  const b = await display();
  f.host.app.orchestrator.store.db.raw.prepare('UPDATE threads SET archived=1 WHERE id=?').run(f.scope.threadId);
  await assert.rejects(approve(b.ticket),{code:'conflict'});
  f.host.app.orchestrator.store.db.raw.prepare('UPDATE threads SET archived=0 WHERE id=?').run(f.scope.threadId);
  const c = await display();
  f.host.app.orchestrator.store.db.raw.prepare("UPDATE worktrees SET checkout_key='other' WHERE thread_id=?").run(f.childThreadId);
  await assert.rejects(approve(c.ticket),{code:'conflict'});
  absent(f.repo,c.branch);
  assert.deepEqual(audit(f),[]);
});

it('FR-ORG-12 预览不触发引用钩子，确认时若引用钩子拒绝则不产生胜出分支', async t => {
  const f = await candidate(t);
  const {display,approve,recover,publications} = actions(f);
  const file = hook(f.repo,'reference-transaction','if test "$1" = prepared; then exit 1; fi');
  const a = await display();
  assert.deepEqual(a.hooks,[file]);
  await assert.rejects(approve(a.ticket),{code:'conflict'});
  assert.equal(recover(),undefined);
  assert.deepEqual(publications,[]);
  absent(f.repo,a.branch);
});
