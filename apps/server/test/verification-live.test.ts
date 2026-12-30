import assert from 'node:assert/strict';
import { it } from 'node:test';
import { join } from 'node:path';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createApp } from '../src/app.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';
import { git, makeRepo, scratch, write } from '../src/workspace/test-helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import type { ProviderEvent } from '@marina/provider-core';

async function fixture(project = false) {
  const temp = scratch('verification');
  const repo = makeRepo(temp.dir, '项目 verify');
  const boot = async () => {
    const app = createApp({ dataDir: temp.dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { client, app, async close() { client.dispose(); await app.close(); } };
  };
  let server = await boot();
  const { thread } = await server.client.call('thread.create', { driverId: 'fake', cwd: repo, command: [process.execPath],
    ...(project && { projectRoot: repo }) });
  const threadId = thread.id;
  return {
    repo, threadId, dir: temp.dir,
    get client() { return server.client; },
    report(event: ProviderEvent) { server.app.orchestrator.recordProviderEvent(threadId, event); },
    exit() { server.app.orchestrator.recordProviderEvent(threadId, { type: 'exited', exitCode: 0, signal: null }); },
    get status() { return server.app.orchestrator.getThread(threadId); },
    configure: (command: string[]) => write(join(repo, 'marina.json'), JSON.stringify({ verify: command })),
    send: (text: string) => server.client.call('thread.send', { threadId, text }),
    read: async () => (await server.client.call('change.get', { threadId, source: 'uncommitted' })).pkg,
    async restart() { await server.close(); server = await boot(); },
    async close() { await server.close(); temp.cleanup(); },
  };
}

it('FR-PRV-06、FR-INB-10 后台工作结束之前禁用手动验证，全部结束后只自动执行一次', async () => {
  const f = await fixture();
  try {
    const marker = join(f.dir, 'run-count');
    const command = [process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1],"x")', marker];
    f.configure(command);
    const params = { threadId: f.threadId, command };
    await f.client.call('change.verify', { ...params, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '验证已授权', 15000);
    unlinkSync(marker);
    await f.send('hang');
    await waitFor(() => f.status?.statusReason === 'session-started', '前台回合启动');
    const report = (taskId: string) => f.report({ type: 'background.started', taskId, name: '执行验证' });
    report('one');
    report('two');
    f.report({ type: 'turn.ended', reason: 'completed' });
    const state = await f.read();
    assert.equal(state.verification?.canRun, false);
    assert.equal(state.merge?.recommended, false);
    assert.match(state.merge!.reasons.join(''), /后台任务/);
    assert.equal(state.verification?.running, false);
    await assert.rejects(f.client.call('change.verify', { ...params, action: 'run' }), { code: 'conflict' });
    f.report({ type: 'background.ended', taskId: 'one' });
    assert.equal((await f.read()).verification?.running, false);
    assert.equal(existsSync(marker), false);
    f.report({ type: 'background.ended', taskId: 'two' });
    f.report({ type: 'background.ended', taskId: 'two' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '后台结束后验证', 15000);
    assert.equal(readFileSync(marker, 'utf8'), 'x');
  } finally { await f.close(); }
});

it('DP-8 / FR-WS-08 FR-REV-05、06 未批准不执行，批准后自动运行，变更命令需再批准，失败不建议合并', async () => {
  const f = await fixture();
  try {
    const { threadId } = f;
    assert.equal((await f.read()).evidence.status, 'missing');
    const marker = join(f.dir, 'verified');
    const ok = [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1],"ok");console.log("tests passed")', marker];
    f.configure(ok);
    await f.send('未授权回合');
    await waitFor(() => f.status?.statusReason === 'verify:skipped', '跳过未授权', 15000);
    assert.equal(existsSync(marker), false);
    assert.equal((await f.read()).evidence.status, 'skipped');
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal((await f.read()).merge?.recommended, false);
    await assert.rejects(f.client.call('change.verify', { threadId, action: 'run', command: ok }), {code: 'confirmation_required'});
    await f.client.call('project.approveCommand', { projectRoot: f.repo, kind: 'verify', command: ok });
    await f.send('已授权回合');
    await waitFor(() => f.status?.statusReason === 'verify:passed', '完成验证', 15000);
    assert.equal(f.status?.status, 'ready');
    const passed = await f.read();
    assert.equal(existsSync(marker), true);
    assert.equal(passed.evidence.status, 'passed');
    assert.ok(passed.evidence.boundCheckpointId);
    assert.ok(passed.evidence.checks[0]!.durationMs >= 0);
    assert.match(passed.evidence.checks[0]!.summary, /tests passed/);
    assert.equal(passed.merge?.recommended, true);
    const fail = [process.execPath, '-e', 'console.error("assert failed");process.exit(2)'];
    f.configure(fail);
    await assert.rejects(f.client.call('change.verify', { threadId, action: 'approveAndRun', command: ok }), {code: 'conflict'});
    await f.send('换了验证命令');
    await waitFor(() => f.status?.statusReason === 'verify:skipped', '新命令未授权', 15000);
    await f.client.call('change.verify', { threadId, action: 'approveAndRun', command: fail });
    await waitFor(() => f.status?.statusReason === 'verify:failed', '失败摘要', 15000);
    const failed = await f.read();
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal(failed.evidence.status, 'failed');
    assert.match(failed.evidence.checks[0]!.summary, /assert failed/);
    assert.equal(failed.merge?.recommended, false);
    f.exit();
    assert.equal(f.status?.status, 'readyUnverified');
    await f.client.call('change.verify', { threadId, action: 'revoke' });
    assert.equal((await f.read()).verification?.approved, false);
  } finally { await f.close(); }
});

it('FR-REV-13 通过证据跨重启保留，未跟踪文件与分支头变化使其过期，恢复文件不能把过期改回通过', async () => {
  const f = await fixture();
  try {
    const command = [process.execPath, '-e', 'console.log("verified")'];
    f.configure(command);
    const run = async () => {
      await f.client.call('change.verify', { threadId: f.threadId, command, action: 'approveAndRun' });
      await waitFor(() => f.status?.statusReason === 'verify:passed', '验证完成', 15000);
    };
    await run();
    await f.restart();
    assert.equal((await f.read()).evidence.status, 'passed');
    write(join(f.repo, 'untracked.js'), 'new');
    assert.equal((await f.read()).evidence.status, 'expired');
    assert.equal(f.status?.status, 'readyUnverified');
    unlinkSync(join(f.repo, 'untracked.js'));
    assert.equal((await f.read()).evidence.status, 'expired');
    await run();
    git(f.repo, ['commit', '--allow-empty', '-qm', 'new head']);
    const after = (await f.client.call('change.get', { threadId: f.threadId, source: 'commits' })).pkg;
    assert.equal(after.evidence.status, 'expired');
    assert.equal(after.merge?.recommended, false);
    assert.match(after.evidence.checks[0]!.summary, /verified/);
  } finally { await f.close(); }
});

it('FR-REV-13、FR-INB-10 等待期间证据过期，取消等待不会把旧的验证通过状态带回来', async () => {
  const f = await fixture();
  try {
    const threadId = f.threadId;
    const command = [process.execPath, '-e', 'console.log("verified")'];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '验证通过', 15000);
    const wait = (source: { kind: 'timer'; dueAt: number } | null) => f.client.call('thread.wait',
      { threadId, expectedLastSeq: f.status!.lastSeq, source });
    await wait({ kind: 'timer', dueAt: Date.now() + 60000 });
    await wait(null);
    assert.equal(f.status?.statusReason, 'verify:passed');
    await wait({ kind: 'timer', dueAt: Date.now() + 60000 });
    write(join(f.repo, 'later.js'), 'after');
    assert.equal((await f.read()).evidence.status, 'expired');
    assert.equal(f.status?.status, 'waiting');
    await f.restart();
    await wait(null);
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal(f.status?.statusReason, 'verify:expired');
    assert.equal((await f.read()).evidence.status, 'expired');
  } finally { await f.close(); }
});

it('FR-REV-05 验证中可停止，重叠请求拒绝，启动新回合不会被旧结果覆盖', async () => {
  const f = await fixture();
  try {
    const threadId = f.threadId;
    const marker = join(f.dir, 'started');
    const command = [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1],"1");setTimeout(()=>{},60000)', marker];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => existsSync(marker), '运行验证进程', 15000);
    assert.equal((await f.read()).verification?.running, true);
    await assert.rejects(f.client.call('thread.wait', { threadId, expectedLastSeq: f.status!.lastSeq,
      source: { kind: 'timer', dueAt: Date.now() + 60000 } }), { code: 'conflict' });
    await assert.rejects(f.client.call('change.verify', { threadId, command, action: 'run' }), { code: 'conflict' });
    await f.client.call('change.verify', { threadId, action: 'cancel' });
    await waitFor(() => f.status?.statusReason === 'verify:skipped', '取消完成', 15000);
    assert.equal(f.status?.status, 'readyUnverified');
    assert.match((await f.read()).evidence.checks[0]!.summary, /取消/);
    await f.client.call('change.verify', { threadId, command, action: 'run' });
    await f.send('hang');
    assert.equal(f.status?.status, 'running');
    assert.equal((await f.read()).merge?.recommended, false);
    assert.equal(f.status?.status, 'running');
  } finally { await f.close(); }
});
it('DP-8 归档打断验证后，恢复线程显示已取消，不能继续显示验证中', async () => {
  const f = await fixture(true);
  try {
    const { threadId } = f;
    const marker = join(f.dir, 'archived');
    const command = [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1],"1");setTimeout(()=>{},60000)', marker];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => existsSync(marker), '启动归档前的验证', 15000);
    await f.client.call('thread.archive', { threadId });
    const deadline = Date.now() + 15000;
    let archived = await f.read();
    while (archived.verification?.running && Date.now() < deadline) archived = await f.read();
    assert.equal(archived.verification?.running, false);
    assert.equal(archived.verification?.canRun, false);
    assert.equal(archived.evidence.status, 'skipped');
    assert.equal((await f.client.call('inbox.list', {})).items.length, 0);
    await f.client.call('thread.archive', { threadId, archived: false });
    assert.equal(f.status?.statusReason, 'verify:skipped');
    assert.equal(f.status?.status, 'readyUnverified');
    const restored = await f.read();
    assert.equal(restored.merge?.recommended, false);
    assert.equal(restored.verification?.canRun, true);
    assert.match(restored.evidence.checks[0]!.summary, /取消/);
  } finally { await f.close(); }
});

it('DP-8 归档中查看变更发现证据过期，恢复线程时状态也必须过期', async () => {
  const f = await fixture(true);
  try {
    const { threadId } = f;
    const command = [process.execPath, '-e', 'process.exit(0)'];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '首次验证', 15000);
    await f.client.call('thread.archive', { threadId });
    write(join(f.repo, 'after.txt'), '归档期间的变更');
    assert.equal((await f.read()).evidence.status, 'expired');
    assert.equal((await f.client.call('inbox.list', {})).items.length, 0);
    await f.client.call('thread.archive', { threadId, archived: false });
    assert.equal(f.status?.statusReason, 'verify:expired');
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal((await f.read()).merge?.recommended, false);
  } finally { await f.close(); }
});

it('DP-8 / FR-REV-13 审查卡、线程和变更包同步区分未验证、通过和过期，复核保留同一张卡', async () => {
  const f = await fixture(true);
  try {
    const threadId = f.threadId;
    const card = async () => {
      const { items } = await f.client.call('inbox.list', {});
      assert.equal(items.length, 1);
      return items[0]!;
    };
    const command = [process.execPath, '-e', 'console.log("checked")'];
    f.configure(command);
    await f.send('等待批准');
    await waitFor(() => f.status?.statusReason === 'verify:skipped', '验证被跳过', 15000);
    const pending = await card();
    assert.match(pending.summary, /无验证证据/);
    assert.equal(f.status?.status, 'readyUnverified');
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '确认后验证', 15000);
    assert.equal(f.status?.status, 'ready');
    assert.equal((await card()).id, pending.id);
    assert.match((await card()).summary, /验证通过/);
    write(join(f.repo, 'untracked.txt'), 'later');
    assert.equal((await f.read()).evidence.status, 'expired');
    assert.equal((await card()).id, pending.id);
    assert.match((await card()).summary, /已过期/);
    assert.equal(f.status?.statusReason, 'verify:expired');
    assert.equal((await f.read()).merge?.recommended, false);
  } finally { await f.close(); }
});

it('DP-8 验证配置损坏不能保留上轮绿色结果', async () => {
  const f = await fixture(true);
  try {
    const threadId = f.threadId;
    const command = [process.execPath, '-e', 'console.log("ok")'];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '初次通过', 15000);
    write(join(f.repo, 'marina.json'), '{');
    await f.send('配置出错的一轮');
    await waitFor(() => f.status?.status !== 'running', '回合结束', 15000);
    const pkg = await f.read();
    assert.ok(pkg.verification?.problem);
    assert.equal(f.status?.statusReason, 'verify:missing');
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal(pkg.evidence.status, 'missing');
    assert.equal(pkg.merge?.recommended, false);
  } finally { await f.close(); }
});

it('DP-8 从已通过进入复验时立即撤下就绪状态，主机重启后说明中断且不重跑', async () => {
  const f = await fixture(true);
  try {
    const threadId = f.threadId;
    const marker = join(f.dir, 'check-runs');
    const command = [process.execPath, '-e',
      'const fs=require("fs");const p=process.argv[1];fs.appendFileSync(p,"x");if(fs.statSync(p).size>1)setTimeout(()=>{},30000)', marker];
    f.configure(command);
    await f.client.call('change.verify', { threadId, command, action: 'approveAndRun' });
    await waitFor(() => f.status?.statusReason === 'verify:passed', '初次通过', 15000);
    await f.client.call('change.verify', { threadId, command, action: 'run' });
    await waitFor(() => readFileSync(marker, 'utf8') === 'xx', '开始复验', 15000);
    const current = await f.read();
    assert.equal(current.verification?.running, true);
    assert.equal(current.merge?.recommended, false);
    assert.equal(f.status?.statusReason, 'verify:running');
    assert.equal(f.status?.status, 'idle');
    await f.restart();
    assert.equal(f.status?.status, 'readyUnverified');
    assert.equal(f.status?.statusReason, 'verify:skipped');
    const after = await f.read();
    assert.equal(after.evidence.status, 'skipped');
    assert.match(after.evidence.checks[0]?.summary ?? '', /中断/);
    assert.equal(after.merge?.recommended, false);
    assert.equal(readFileSync(marker, 'utf8'), 'xx');
  } finally { await f.close(); }
});
