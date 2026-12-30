import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import type { ProviderAdapter } from '@marina/provider-core';
import { PTY_CAPABILITIES } from '@marina/provider-pty';
import { createApp, type App } from '../src/app.ts';
import { findOnPath } from '../src/discover.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const owner: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };

function sandbox(t: TestContext, installed = true) {
  const tmp = scratch('welcome');
  const root = realpathSync(tmp.dir);
  const bin = join(root, 'bin');
  const project = join(root, '项目 空格');
  const agent = join(bin, 'codex');
  mkdirSync(bin);
  mkdirSync(project);
  const previous = Object.fromEntries(['PATH', 'SHELL', 'HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].map(k => [k, process.env[k]]));
  const gitPath = findOnPath('git', previous.PATH)!;
  symlinkSync(gitPath, join(bin, 'git'));
  process.env.PATH = bin;
  delete process.env.SHELL;
  process.env.HOME = root;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  if (installed) {
    writeFileSync(agent, '#!/bin/sh\necho "$*" >> "$0.calls"\necho "codex 3.2.1"\n', { mode: 0o755 });
  }
  const fake = new FakeAdapter();
  const providers = new Map<string, ProviderAdapter>(['codex', 'pty'].map(id => [id, {
    id, capabilities: id === 'pty' ? PTY_CAPABILITIES : fake.capabilities,
    startSession: fake.startSession.bind(fake),
  }]));
  let app: App;
  t.after(async () => {
    try { await app?.close(); } finally {
      for (const [k, v] of Object.entries(previous)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      tmp.cleanup();
    }
  });
  const boot = () => createApp({ dataDir: join(root, 'data'), knownBinaries: ['codex', 'claude'], adapters: providers, idleReclaim: false });
  app = boot();
  const raw = (method: string, input: unknown, conn = owner) => dispatch(app.ctx, conn, method, input);
  const call = <M extends RpcMethodName>(method: M, input: RpcParams<M>) => raw(method, input) as Promise<RpcResult<M>>;
  const read = () => call('onboarding.get', {});
  const restart = async () => { await app.close(); app = boot(); };
  const scan = async () => {
    await call('onboarding.acknowledge', {});
    return call('onboarding.scan', {});
  };
  return { root, bin, fake, agent, project, call, raw, read, restart, scan, get app() { return app; } };
}

it('FR-INS-05 只有空主机自动欢迎，未确认前不会扫描。暂时关闭后可手动恢复', async t => {
  const f = sandbox(t);
  const initial = await f.read();
  assert.equal(initial.automatic, true);
  assert.equal(initial.next, 'disclose');
  assert.equal(initial.state, null);
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.disclosure.map(d => d.id), ['dataLocation', 'noTelemetry', 'howToExit']);
  assert.ok(initial.disclosure[0]?.body.zh.includes(join(f.root, 'data')));
  assert.match(initial.disclosure[2]?.body.en ?? '', /ruddan stop/);
  assert.match(initial.disclosure[2]?.body.zh ?? '', /Ctrl\+C/);
  await assert.rejects(f.call('onboarding.scan', {}), { code: 'conflict' });
  await assert.rejects(f.call('onboarding.openProject', { path: f.project }), { code: 'conflict' });
  assert.ok(!existsSync(f.agent + '.calls'));
  assert.equal((await f.call('onboarding.dismiss', {})).automatic, false);
  await f.restart();
  assert.equal((await f.read()).automatic, false);
  const ack = await f.call('onboarding.acknowledge', {});
  assert.equal(ack.next, 'scan');
  await f.restart();
  assert.deepEqual((await f.read()).state, ack.state);
  assert.ok(!existsSync(f.agent + '.calls'));
});

it('FR-INS-03 原有项目不被接管，明确进入向导仍可使用', async t => {
  const f = sandbox(t);
  f.app.ctx.projects.open(f.project);
  assert.equal((await f.read()).automatic, false);
  assert.equal((await f.scan()).next, 'project');
  await f.restart();
  assert.equal((await f.read()).automatic, false);
  assert.equal((await f.read()).state?.steps.scan.status, 'done');
});

it('FR-INS-03 未知登录状态可主动选择。关联项目并按监督模式发送，回执重试和重启不重复发送', async t => {
  const f = sandbox(t);
  const scan = await f.scan();
  assert.equal(scan.summary.outcome, 'loginUnknown');
  assert.deepEqual(scan.summary.usable, []);
  assert.deepEqual(scan.summary.selectable, ['codex']);
  assert.equal(scan.summary.agents.find(agent => agent.binary === 'codex')?.version, '3.2.1');
  assert.equal(readFileSync(f.agent + '.calls', 'utf8'), '--version\n');
  assert.equal(f.fake.sessions.length, 0);
  writeFileSync(join(f.project, 'marina.json'), '{"setup":["false"]}');
  const chosen = await f.call('onboarding.openProject', { path: f.project, revision: scan.revision });
  assert.equal(chosen.project.hasMarinaConfig, true);
  assert.equal(chosen.project.path, f.project);
  assert.equal((await f.call('project.list', {})).projects[0]?.id, chosen.project.id);
  assert.equal(chosen.next, 'firstMessage');
  await f.restart();
  assert.equal((await f.read()).automatic, true);
  const payload = { text: '简要介绍这个项目', driverId: 'codex', revision: chosen.revision };
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, mode: 'fullAccess' }), { code: 'invalid_params' });
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, projectRoot: f.root }), { code: 'invalid_params' });
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, driverId: 'claude' }), { code: 'unsupported' });
  assert.equal(f.app.orchestrator.listThreads(true).length, 0);
  const sent = await f.call('onboarding.firstMessage', payload);
  assert.equal(sent.thread?.cwd, f.project);
  assert.equal(sent.thread?.projectId, chosen.project.id);
  assert.equal(sent.thread?.mode, 'supervised');
  assert.equal(sent.next, null);
  assert.equal(sent.automatic, false);
  assert.equal(sent.state?.firstMessage.threadId, sent.thread?.id);
  await assert.rejects(f.call('thread.send', { threadId: sent.thread!.id, text: '', startOnly: true }), { code: 'unsupported' });
  await waitFor(() => !!f.fake.sessions[0]?.received.length, '首条消息已交给模拟驱动');
  assert.deepEqual(f.fake.sessions[0]?.received, ['write:' + payload.text]);
  const retry = await f.call('onboarding.firstMessage', payload);
  assert.equal(retry.commandId, sent.commandId);
  assert.equal(retry.thread?.id, sent.thread?.id);
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, text: '另一条消息' }), { code: 'conflict' });
  await f.restart();
  assert.equal((await f.call('onboarding.firstMessage', payload)).thread?.id, sent.thread?.id);
  assert.equal(f.app.orchestrator.listThreads(true).length, 1);
  assert.equal(f.fake.sessions.length, 1);
  assert.equal((await f.read()).next, null);
});

it('FR-INS-04 没装程序时只给安装引导和通用终端。自然语言绝不自动变成命令', async t => {
  const f = sandbox(t, false);
  const scan = await f.scan();
  assert.equal(scan.summary.outcome, 'noAgents');
  assert.equal(scan.terminal, true);
  assert.equal(scan.summary.guidance.length, 2);
  assert.ok(scan.summary.guidance.every(g => g.install.status === 'reachable' && g.install.url.startsWith('https://')));
  await f.call('onboarding.skipProject', { reason: 'temporary' });
  await assert.rejects(f.call('onboarding.firstMessage', { text: '查看文件' }), { code: 'invalid_params' });
  await assert.rejects(f.call('onboarding.firstMessage', { driverId: 'pty', text: 'pwd' }), { code: 'confirmation_required' });
  assert.equal(f.fake.sessions.length, 0);
  const opened = await f.call('onboarding.firstMessage', { text: '', driverId: 'terminal', confirmTerminal: true, cwd: f.project });
  assert.equal(opened.thread?.driverId, 'pty');
  assert.equal(opened.thread?.projectId, null);
  assert.equal(opened.thread?.cwd, f.project);
  await waitFor(() => f.fake.sessions.length === 1, '终端已准备');
  assert.deepEqual(f.fake.sessions[0]?.received, []);
  const id = opened.thread!.id;
  assert.ok(!f.app.orchestrator.store.readEvents(id, 1, 100).some(e => e.payload.type === 'user.message'));
  await f.call('thread.send', { threadId: id, text: '', startOnly: true });
  assert.equal(f.fake.sessions.length, 1);
  assert.deepEqual(f.fake.sessions[0]?.received, []);
  for (const other of [{ text: 'echo 1' }, { startOnly: false }, { model: 'demo' }, { files: [] }, { followUp: 'steer' }]) {
    await assert.rejects(f.raw('thread.send', { threadId: id, text: '', startOnly: true, ...other }), { code: 'invalid_params' });
  }
  await f.call('thread.send', { threadId: id, text: '' });
  assert.deepEqual(f.fake.sessions[0]?.received, ['write:']);
  await f.call('thread.archive', { threadId: id, archived: true });
  await assert.rejects(f.call('thread.send', { threadId: id, text: '', startOnly: true }), { code: 'conflict' });
});

it('从本机新对话选目录不改变首启进度、项目和对话，配对设备不可浏览本机目录', async t => {
  const f = sandbox(t);
  const path = join(f.root, 'main');
  mkdirSync(path);
  mkdirSync(join(path, '项目 A'));
  mkdirSync(join(path, '.private'));
  symlinkSync(f.bin, join(path, 'link'));
  writeFileSync(join(path, 'file'), '');
  const before = await f.read();
  await assert.rejects(f.call('onboarding.folders', { path }), { code: 'conflict' });
  const result = await f.call('project.folders', { path, search: '项目' });
  assert.deepEqual(result.folders, ['项目 A']);
  assert.deepEqual((await f.call('project.folders', { path })).folders, ['项目 A']);
  await assert.rejects(f.raw('project.folders', { path, recursive: true }), { code: 'invalid_params' });
  await assert.rejects(f.call('project.folders', { path: 'relative' }), { code: 'invalid_params' });
  for (const remote of [{ sessionId: 'paired' }, { restrictToThread: 'single' },
    { transport: { source: 'loopback', facts: { loopback: true, tls: false } } }]) {
    await assert.rejects(f.raw('project.folders', { path }, { ...owner, ...remote }), { code: 'permission_denied' });
  }
  assert.deepEqual(await f.read(), before);
  assert.deepEqual((await f.call('project.list', {})).projects, []);
  assert.deepEqual((await f.call('thread.list', {})).threads, []);
});

it('FR-INS-03 目录选择只列一层可见目录，可分页筛选，不扫描链接目标', async t => {
  const f = sandbox(t);
  const dir = join(f.root, 'projects');
  mkdirSync(dir);
  for (let i = 1; i <= 85; i++) mkdirSync(join(dir, 'demo-' + i));
  mkdirSync(join(dir, '.hidden'));
  writeFileSync(join(dir, 'test.txt'), 'ignored');
  symlinkSync(f.bin, join(dir, 'linked'));
  await assert.rejects(f.call('onboarding.folders', { path: dir }), { code: 'conflict' });
  await f.scan();
  const first = await f.call('onboarding.folders', { path: dir });
  assert.equal(first.more, true);
  assert.equal(first.parent, f.root);
  assert.equal(first.folders.length, 80);
  assert.equal(first.folders[0], 'demo-1');
  const rest = await f.call('onboarding.folders', { path: dir, offset: 80 });
  assert.deepEqual(rest.folders, ['demo-81', 'demo-82', 'demo-83', 'demo-84', 'demo-85']);
  assert.equal(rest.more, false);
  assert.deepEqual((await f.call('onboarding.folders', { path: dir, search: 'Mo-84' })).folders, ['demo-84']);
  await assert.rejects(f.call('onboarding.folders', { path: 'relative' }), { code: 'invalid_params' });
  await assert.rejects(f.call('onboarding.folders', { path: join(dir, 'test.txt') }), { code: 'not_found' });
});

it('FR-INS-03 克隆到用户选定的父目录，指定分支，失败不推进，不覆盖已有目录，不执行配置', async t => {
  const f = sandbox(t);
  const repo = makeRepo(f.root, 'source');
  git(repo, ['checkout', '-b', 'other']);
  writeFileSync(join(repo, 'marina.json'), '{"setup":["false"]}');
  git(repo, ['add', 'marina.json']);
  git(repo, ['commit', '-m', 'test']);
  const parentDir = join(f.root, '放在 这里');
  await f.scan();
  const clone = (remote: string, ref?: string) => f.call('onboarding.cloneProject', { remote, parentDir, ref });
  for (const remote of ['https://user@invalid.example/repo', 'https://invalid.example/repo?token=hidden', 'not/absolute', '--option']) {
    await assert.rejects(clone(remote), { code: 'invalid_params' });
  }
  assert.ok(!existsSync(parentDir));
  await assert.rejects(clone(repo, 'not-a-branch'), { code: 'unavailable' });
  assert.equal((await f.read()).next, 'project');
  assert.equal(f.app.ctx.projects.list().length, 0);
  const done = await clone(repo, 'other');
  assert.equal(done.project.path, join(parentDir, 'source'));
  assert.equal(done.state?.project.source, 'cloned');
  assert.equal(done.project.hasMarinaConfig, true);
  assert.equal(f.fake.sessions.length, 0);
  const back = await f.call('onboarding.back', { step: 'project' });
  assert.equal(back.next, 'project');
  await assert.rejects(clone(repo), { code: 'conflict' });
  assert.equal(readFileSync(join(done.project.path, 'marina.json'), 'utf8'), '{"setup":["false"]}');
  assert.equal((await f.call('onboarding.openProject', { path: done.project.path })).next, 'firstMessage');
});

it('FR-INS-03 并发窗口、旧进度与退回重新扫描不能重复执行', async t => {
  const f = sandbox(t);
  const scan = await f.scan();
  const options = { path: f.project, revision: scan.revision };
  const results = await Promise.allSettled([
    f.call('onboarding.openProject', options), f.call('onboarding.skipProject', { reason: 'temporary', revision: scan.revision }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(f.call('onboarding.back', { step: 'scan', revision: scan.revision }), { code: 'conflict' });
  assert.equal((await f.call('onboarding.back', { step: 'scan' })).next, 'scan');
  rmSync(f.agent);
  const again = await f.call('onboarding.scan', {});
  assert.equal(again.summary.outcome, 'noAgents');
  assert.deepEqual(again.summary.selectable, []);
});

it('FR-INS-03 已持久化的发送回执能恢复中断的最后一步，旧窗口重复提交也不启动第二个会话', async t => {
  const f = sandbox(t);
  await f.scan();
  const step = await f.call('onboarding.skipProject', { reason: 'temporary' });
  const params = { text: 'one time', driverId: 'codex', cwd: f.project, revision: step.revision };
  const sent = await f.call('onboarding.firstMessage', params);
  await waitFor(() => !!f.fake.sessions[0]?.received.length, '已处理第一次请求');
  f.app.orchestrator.store.db.raw.prepare('UPDATE onboarding_progress SET state=?').run(JSON.stringify(step.state));
  await f.restart();
  const recovered = await f.read();
  assert.equal(recovered.state?.firstMessage.threadId, sent.thread?.id);
  assert.equal(recovered.next, null);
  await f.restart();
  assert.deepEqual((await f.read()).state, recovered.state);
  assert.equal((await f.read()).revision, recovered.revision);
  assert.equal((await f.call('onboarding.firstMessage', params)).commandId, sent.commandId);
  assert.equal(f.fake.sessions.length, 1);
  assert.equal(f.app.orchestrator.listThreads(true).length, 1);
});

it('FR-INS-03 远程、未授权及访客不能借首启接口读取主机或写入，无效参数不触发操作', async t => {
  const f = sandbox(t);
  for (const conn of [
    { ...owner, sessionId: 'phone' }, { ...owner, restrictToThread: 'only' }, { ...owner, scopes: [] },
    { ...owner, transport: { facts: { loopback: true, tls: true }, source: 'test' } },
  ]) {
    for (const name of ['get', 'acknowledge', 'scan', 'openProject', 'cloneProject', 'folders', 'back', 'dismiss', 'skipProject', 'firstMessage']) {
      await assert.rejects(f.raw('onboarding.' + name, {}, conn), { code: 'permission_denied' });
    }
  }
  await assert.rejects(f.raw('onboarding.get', { host: 'elsewhere' }), { code: 'invalid_params' });
  await assert.rejects(f.raw('onboarding.acknowledge', { revision: -1 }), { code: 'invalid_params' });
  assert.equal((await f.read()).revision, 0);
  assert.equal(f.fake.sessions.length, 0);
});
