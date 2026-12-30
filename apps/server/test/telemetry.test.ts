import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { DEFAULT_ENVIRONMENT_SETTINGS, LOCAL_CONNECTION_SCOPES, type RpcResult } from '@marina/contracts';
import { createApp, type App } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const boot = (dataDir: string) => createApp({ dataDir, version: '0.2.3', knownBinaries: [], adapters: new Map([['fake', new FakeAdapter()]]) });
const configure = (app: App, item: string, enabled: boolean) => dispatch(app.ctx, local, 'telemetry.configure', { item, enabled });
const read = (app: App) => dispatch(app.ctx, local, 'telemetry.export', {});

async function activity(app: App, cwd: string, text: string) {
  const created = await dispatch(app.ctx, local, 'thread.create', {
    title: 'private-project-title', driverId: 'fake', cwd, command: [process.execPath],
  }) as { thread: { id: string } };
  const id = created.thread.id;
  await dispatch(app.ctx, local, 'thread.send', { threadId: id, text, clientMessageId: 'm-' + id });
  await waitFor(() => ['idle', 'waiting'].includes(app.orchestrator.getThread(id)!.status), '临时线程完成');
  return id;
}

it('FR-SEC-06 新装和旧版仅保存过偏好的环境均未授权，导出无记录', async () => {
  for (const legacy of [false, true]) {
    const temp = scratch('telemetry-default');
    if (legacy) writeFileSync(join(temp.dir, 'settings.json'), JSON.stringify({
      keepAwake: false, keepDays: 15, telemetry: { usageCounts: true, featureUsage: 'false', unknown: true },
    }));
    const app = boot(temp.dir);
    try {
      assert.deepEqual(app.settings.get().telemetry, DEFAULT_ENVIRONMENT_SETTINGS.telemetry);
      if (legacy) assert.equal(app.settings.get().keepDays, 15);
      assert.deepEqual(await read(app), { schemaVersion: 1 });
      await assert.rejects(dispatch(app.ctx, local, 'settings.update', { patch: { telemetry: { usageCounts: true } } }),
        { code: 'invalid_params' });
    } finally { await app.close(); temp.cleanup(); }
  }
});

it('FR-SEC-06 只有本机能逐项授权和导出，远程连接即使拥有设置作用域也不能操作', async () => {
  const temp = scratch('telemetry-access');
  const app = boot(temp.dir);
  try {
    for (const conn of [{ ...local, sessionId: 'phone' }, { ...local, restrictToThread: 'guest' },
      { ...local, transport: { facts: { loopback: true, tls: false }, source: '127.0.0.1' } }, { ...local, scopes: [] }]) {
      const deny = (method: string, input: unknown) => assert.rejects(dispatch(app.ctx, conn, method, input), { code: 'permission_denied' });
      await deny('telemetry.export', {});
      await deny('telemetry.configure', { item: 'usageCounts', enabled: true });
      await deny('settings.update', { patch: { telemetry: { usageCounts: true }, keepAwake: true } });
    }
    assert.equal(app.settings.get().keepAwake, false);
    assert.deepEqual(await read(app), { schemaVersion: 1 });
    for (const params of [{}, { item: 'paths', enabled: true }, { item: 'version', enabled: 'true' },
      { item: 'version', enabled: true, payload: 'ignored' }]) {
      await assert.rejects(dispatch(app.ctx, local, 'telemetry.configure', params), { code: 'invalid_params' });
    }
    await assert.rejects(dispatch(app.ctx, local, 'telemetry.export', { path: 'outside' }), { code: 'invalid_params' });
    await configure(app, 'version', true);
    assert.deepEqual(await read(app), { schemaVersion: 1, version: '0.2.3' });
  } finally { await app.close(); temp.cleanup(); }
});

it('FR-SEC-06 只记授权后的真实事件，分组独立、重启不重放、关闭即删除且不会从历史补计', async () => {
  const temp = scratch('telemetry-private');
  let app = boot(temp.dir);
  const stored = () => app.orchestrator.store.db.raw.prepare('SELECT metric, total FROM local_telemetry ORDER BY metric').all();
  try {
    await activity(app, temp.dir, 'ask-question');
    assert.deepEqual(stored(), []);
    await configure(app, 'usageCounts', true);
    const thread = await activity(app, temp.dir, 'private-user-input');
    assert.deepEqual(await read(app), { schemaVersion: 1, usageCounts: { threadsCreated: 1, turnsStarted: 1 } });
    await configure(app, 'featureUsage', true);
    await activity(app, temp.dir, 'ask-question');
    await activity(app, temp.dir, 'ask-permission');
    await configure(app, 'usageCounts', true);
    const expected = { schemaVersion: 1, usageCounts: { threadsCreated: 3, turnsStarted: 3 },
      featureUsage: { approvalsRequested: 1, questionsAsked: 1, checkpointsSaved: 0 } };
    assert.deepEqual(await read(app), expected);
    const ordinary = await dispatch(app.ctx, local, 'settings.update', { patch: { keepDays: 16 } }) as RpcResult<'settings.update'>;
    assert.equal(ordinary.settings.telemetry.usageCounts, true);
    const rows = stored();
    assert.equal(rows.length, 5);
    for (const value of [temp.dir, thread, 'private-project-title', 'private-user-input', 'ask-question', 'npm test',
      app.getStatus().environmentId, app.getStatus().name]) {
      assert.ok(!JSON.stringify([rows, expected]).includes(value), '无原文、路径、项目或机器标识');
    }
    await app.close();
    app = boot(temp.dir);
    assert.deepEqual(await read(app), expected);
    assert.equal(app.settings.get().keepDays, 16);
    await configure(app, 'usageCounts', false);
    await activity(app, temp.dir, 'ask-question');
    assert.deepEqual(await read(app), { schemaVersion: 1, featureUsage: { ...expected.featureUsage, questionsAsked: 2 } });
    assert.equal(stored().length, 3);
    await configure(app, 'usageCounts', true);
    await configure(app, 'featureUsage', false);
    assert.deepEqual(await read(app), { schemaVersion: 1, usageCounts: { threadsCreated: 0, turnsStarted: 0 } });
    await configure(app, 'usageCounts', false);
    assert.deepEqual(stored(), []);
    await app.close();
    app = boot(temp.dir);
    assert.deepEqual(await read(app), { schemaVersion: 1 });
  } finally { await app.close(); temp.cleanup(); }
});

it('FR-SEC-06 成功保存的检查点只计一次，跳过和重复结束不计入', async () => {
  const temp = scratch('telemetry-checkpoint');
  const repo = makeRepo(temp.dir);
  const adapter = new FakeAdapter();
  const app = createApp({ dataDir: join(temp.dir, 'db'), knownBinaries: [], adapters: new Map([['fake', adapter]]) });
  try {
    await configure(app, 'featureUsage', true);
    const { thread } = await dispatch(app.ctx, local, 'thread.create', {
      title: '临时项目', projectRoot: repo, driverId: 'fake', command: [process.execPath],
    }) as RpcResult<'thread.create'>;
    const send = (text: string) => dispatch(app.ctx, local, 'thread.send', { threadId: thread.id, text, clientMessageId: text });
    await send('done');
    await waitFor(() => app.orchestrator.getThread(thread.id)?.status === 'idle', '首轮无改动');
    await send('hang');
    await waitFor(() => adapter.sessions[0]?.received.includes('write:hang') === true, '第二轮已经开始');
    writeFileSync(join(thread.cwd, 'src/a.js'), 'console.log(2)\n');
    adapter.sessions[0]!.finishTurn();
    adapter.sessions[0]!.finishTurn();
    assert.equal(app.orchestrator.checkpoints(thread.id).length, 1);
    assert.deepEqual(await read(app), { schemaVersion: 1, featureUsage: { approvalsRequested: 0, questionsAsked: 0, checkpointsSaved: 1 } });
  } finally { await app.close(); temp.cleanup(); }
});

it('FR-SEC-06 授权写入失败会回滚整组，异常细节不会传到设置页', async t => {
  const temp = scratch('telemetry-error');
  const app = boot(temp.dir);
  const db = app.orchestrator.store.db.raw;
  try {
    const view = async () => (await dispatch(app.ctx, local, 'onboarding.get', {}) as RpcResult<'onboarding.get'>)
      .disclosure.find(entry => entry.id === 'noTelemetry')!.body;
    assert.match((await view()).zh, /均已关闭/);
    await configure(app, 'usageCounts', true);
    assert.match((await view()).en, /export/);
    await activity(app, temp.dir, 'done');
    db.exec(`CREATE TEMP TRIGGER fail_second BEFORE DELETE ON local_telemetry
      WHEN old.metric='turnsStarted' BEGIN SELECT RAISE(ABORT, 'private-storage-error'); END`);
    await assert.rejects(configure(app, 'usageCounts', false), { code: 'internal', message: '无法保存本机使用数据设置' });
    assert.equal(app.settings.get().telemetry.usageCounts, true);
    assert.deepEqual(await read(app), { schemaVersion: 1, usageCounts: { threadsCreated: 1, turnsStarted: 1 } });
    db.exec('DROP TRIGGER fail_second');
    await configure(app, 'usageCounts', false);
    assert.match((await view()).zh, /均已关闭/);
    assert.deepEqual(await read(app), { schemaVersion: 1 });
    t.mock.method(app.ctx.telemetry, 'snapshot', () => { throw new Error('private-' + temp.dir); });
    await assert.rejects(read(app), { code: 'internal', message: '无法读取本机使用数据' });
  } finally { await app.close(); temp.cleanup(); }
});

it('FR-SEC-06 异常观察器按需安装，既不接管异常也不导出堆栈、位置或构建附加信息', async () => {
  const temp = scratch('telemetry-monitor');
  const monitors = () => process.listenerCount('uncaughtExceptionMonitor');
  const initial = monitors();
  const previous = new Set(process.listeners('uncaughtExceptionMonitor'));
  const handlers = process.listenerCount('uncaughtException');
  const app = createApp({ dataDir: temp.dir, version: '0.2.3+private-label', knownBinaries: [], adapters: new Map() });
  try {
    assert.equal(monitors(), initial);
    await configure(app, 'version', true);
    await configure(app, 'operatingSystem', true);
    await configure(app, 'crashReports', true);
    await configure(app, 'crashReports', true);
    assert.equal(monitors(), initial + 1);
    assert.equal(process.listenerCount('uncaughtException'), handlers);
    // 仅通知测试进程内的观察器，不触发真实崩溃。
    const observer = process.listeners('uncaughtExceptionMonitor').find(listener => !previous.has(listener));
    assert.ok(observer);
    observer(new Error('private-error-' + temp.dir), 'uncaughtException');
    observer(new Error('private-user-input'), 'unhandledRejection');
    const base = { schemaVersion: 1, version: '0.2.3', operatingSystem: process.platform };
    assert.deepEqual(await read(app), { ...base, crashReports: { uncaughtExceptions: 1, unhandledRejections: 1 } });
    await configure(app, 'crashReports', false);
    assert.equal(monitors(), initial);
    assert.deepEqual(await read(app), base);
    await configure(app, 'crashReports', true);
    assert.deepEqual(await read(app), { ...base, crashReports: { uncaughtExceptions: 0, unhandledRejections: 0 } });
  } finally { await app.close(); temp.cleanup(); }
  assert.equal(monitors(), initial);
});
