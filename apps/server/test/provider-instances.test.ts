import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import type { Connection } from '../src/rpc.ts';
import { local, providerFixture } from './provider-fixture.ts';

it('FR-PRV-03 实例目录独占，身份固定。删除配置不删除用户目录', async t => {
  const f = providerFixture(t);
  const first = await f.save('工作');
  assert.equal(statSync(first.dataDir).mode & 0o777, 0o700);
  const folder = f.folder('自备身份');
  const second = await f.save('家用', { dataDir: folder });
  assert.equal(second.dataDir, folder);
  assert.notEqual(first.dataDir, second.dataDir);
  const alias = join(f.root, '另一个入口');
  symlinkSync(folder, alias, 'dir');
  mkdirSync(join(folder, '子目录'));
  for (const dataDir of [folder, alias, join(folder, '子目录')]) {
    await assert.rejects(f.save('重复身份', { dataDir }), { code: 'conflict' });
  }
  for (const dataDir of [f.host, join(f.root, '不存在'), f.root, f.program]) {
    await assert.rejects(f.save('不支持', { dataDir }), { code: 'invalid_params' });
  }
  await assert.rejects(f.save(' 工作 '), { code: 'conflict' });
  await f.restart();
  assert.deepEqual((await f.call('provider.instanceSettings', {})).instances.find(i => i.id === first.id), first);
  const old = { id: second.id, expectedUpdatedAt: second.updatedAt };
  await assert.rejects(f.call('provider.saveInstance', { ...old, config: f.config('业务', { dataDir: f.folder('新目录') }) }), { code: 'conflict' });
  const { instance } = await f.call('provider.saveInstance', { ...old, config: f.config('个人') });
  assert.equal(instance.dataDir, folder);
  assert.ok(instance.updatedAt > second.updatedAt);
  await assert.rejects(f.call('provider.removeInstance', old), { code: 'conflict' });
  await assert.rejects(f.call('provider.saveInstance', { ...old, config: f.config('回退') }), { code: 'conflict' });
  const note = join(folder, 'keep');
  writeFileSync(note, '原样保留');
  await f.call('provider.removeInstance', { id: instance.id, expectedUpdatedAt: instance.updatedAt });
  assert.equal(readFileSync(note, 'utf8'), '原样保留');
  assert.equal((await f.call('provider.instances', {})).instances.length, 1);
  assert.deepEqual(f.entries(), []);
});

it('FR-PRV-03 已有配置目录不能指向其他身份，自检和实际启动都要复核', async t => {
  const f = providerFixture(t);
  const shared = f.folder('其他身份');
  for (const [driverId, target] of [['codex', '.codex'], ['claude', '.claude'], ['opencode', '.local/share/opencode'],
    ['opencode', '.local'], ['acp', '.tmp']] as const) {
    const dataDir = f.folder(driverId + target.replaceAll('/', '-'));
    if (target.includes('/')) mkdirSync(join(dataDir, '.local', 'share'), { recursive: true });
    symlinkSync(shared, join(dataDir, target), 'dir');
    await assert.rejects(f.save(driverId, { driverId, dataDir, args: [] }), { code: 'conflict' });
  }
  const row = await f.save('独立环境');
  const thread = await f.thread(row.id, '项目');
  symlinkSync(shared, join(row.dataDir, '.config'), 'dir');
  await assert.rejects(f.call('provider.probeInstance', { id: row.id }), { code: 'conflict' });
  await f.send(thread.id, '不能送达');
  await f.wait(thread.id, 'failed');
  assert.ok(f.events(thread.id).some(e => e.type === 'error' && e.message.includes('身份目录')));
  assert.deepEqual(f.entries(), []);
});

it('FR-PRV-14 实例启动时程序被移走，线程记录不展示本机程序路径', async t => {
  const f = providerFixture(t);
  const row = await f.save('旧路径');
  const thread = await f.thread(row.id, '项目');
  renameSync(f.program, f.program + '.moved');
  await f.send(thread.id, '不要重试');
  await f.wait(thread.id, 'failed');
  assert.ok(f.events(thread.id).some(e => e.type === 'error' && e.message.includes('探测')));
  assert.ok(!JSON.stringify(f.events(thread.id)).includes(f.program));
  assert.deepEqual(f.entries(), []);
});

it('FR-PRV-10 配对连接只能获取实例名称，不能覆盖程序。管理与自检限本机', async t => {
  const f = providerFixture(t);
  const personal = await f.save('个人');
  const remote = { ...local, sessionId: 'device' };
  const guest = { ...local, restrictToThread: 'guest-thread' };
  const denied: Connection[] = [
    { ...local, scopes: ['provider:read'] }, { ...local, scopes: ['settings:write'] }, guest, remote,
    { ...local, transport: { facts: { loopback: true, tls: false }, source: '127.0.0.1' } },
  ];
  await assert.rejects(f.call('provider.instances', {}, guest), { code: 'permission_denied' });
  for (const conn of denied) {
    for (const method of ['provider.instanceSettings', 'provider.removeInstance', 'provider.saveInstance', 'provider.probeInstance', 'provider.signInCommand']) {
      await assert.rejects(f.raw(method, {}, conn), { code: 'permission_denied' });
    }
  }
  assert.deepEqual(await f.call('provider.instances', {}, remote), { instances: [{ id: personal.id, label: '个人', driverId: 'opencode' }] });
  const params = { cwd: f.folder('工作区'), providerInstanceId: personal.id };
  for (const extra of [{ command: [f.program] }, { driverId: 'opencode' }, { env: {} }, { providerInstanceId: 12 }]) {
    await assert.rejects(f.raw('thread.create', { ...params, ...extra }, remote), { code: 'invalid_params' });
  }
  await assert.rejects(f.raw('thread.create', { ...params, providerInstanceId: 'unknown' }, remote), { code: 'not_found' });
  const { thread } = await f.call('thread.create', params, remote);
  assert.equal(thread.provider.instanceId, personal.id);
  assert.equal(thread.provider.label, personal.label);
  assert.deepEqual(thread.command, ['opencode']);
  assert.ok(!JSON.stringify(thread).includes(f.program));
  assert.ok(!JSON.stringify(await f.call('thread.list', {}, remote)).includes('--log-level'));
  assert.deepEqual(f.entries(), []);
  assert.equal((await f.call('provider.instanceSettings', {})).instances[0]?.referenced, true);
  await f.call('thread.archive', { threadId: thread.id });
  await assert.rejects(f.call('provider.removeInstance', { id: personal.id, expectedUpdatedAt: personal.updatedAt }), { code: 'conflict' });
  assert.ok(existsSync(personal.dataDir));
});

it('FR-PRV-10 只生成本机可见的登录命令，专用目录、参数和程序路径逐字核对', async t => {
  const f = providerFixture(t);
  const program = join(f.root, "a program's $HOME");
  writeFileSync(program, [
    '#!/bin/sh',
    'printf "%s\\n" "$*" "$PWD" "$HOME" "$TMPDIR" "$XDG_DATA_HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" "$MARINA_GROUP" "$MARINA_TEST_PRIVATE"',
  ].join('\n'), { mode: 0o700 });
  for (const [driverId, expected] of [['codex', 'login'], ['claude', 'auth login'], ['opencode', 'auth login --standalone']] as const) {
    const dataDir = f.folder(driverId + " 工作's $HOME");
    const args = driverId === 'opencode' ? ['--log-level', 'info'] : [];
    const row = await f.save(driverId, { driverId, program, dataDir, args });
    const params = { id: row.id, expectedUpdatedAt: row.updatedAt };
    const { command } = await f.call('provider.signInCommand', params);
    assert.doesNotMatch(command, /MARINA_GROUP|group-|--log-level|\n/);
    const result = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', cwd: f.root });
    assert.deepEqual(result.split('\n'), [expected, dataDir, dataDir, join(dataDir, '.tmp'), join(dataDir, '.local/share'),
      driverId === 'codex' ? join(dataDir, '.codex') : '', driverId === 'claude' ? join(dataDir, '.claude') : '', '', '', '']);
    await assert.rejects(f.call('provider.signInCommand', { ...params, expectedUpdatedAt: 1 }), { code: 'conflict' });
    await assert.rejects(f.raw('provider.signInCommand', { ...params, command: 'other' }), { code: 'invalid_params' });
  }
  const acp = await f.save('ACP', { driverId: 'acp', args: [] });
  await assert.rejects(f.call('provider.signInCommand', { id: acp.id, expectedUpdatedAt: acp.updatedAt }), { code: 'unsupported' });
  assert.deepEqual(f.entries(), []);
});

it('FR-PRV-16 不保存或回显凭据，禁止覆写受管目录、审批档位和启动设置', async t => {
  const f = providerFixture(t);
  const config = f.config('工作', { driverId: 'claude', args: [] });
  const sample = 'never-store-this-test-value';
  for (const bad of [
    { driverId: 'pty' }, { program: './foo' }, { label: '\n' }, { args: ['--resume'] }, { args: ['--full-auto=true'] },
    { args: ['--api-key=' + sample] }, { args: ['--token', sample] }, { args: ['--permission-mode', 'plan'] },
    { args: ['-c', 'disabled'] }, { env: { API_TOKEN: sample } }, { env: { ROOT: 'https://demo:' + sample + '@example.invalid' } },
    { env: { HOME: 'new' } }, { env: { XDG_CACHE_HOME: 'new' } }, { env: { CLAUDE_CONFIG_DIR: 'new' } },
    { env: { CODEX_HOME: 'new' } }, { env: { OPENCODE_CONFIG: 'new' } }, { env: { SSH_AUTH_SOCK: 'new' } },
    { env: { NODE_OPTIONS: 'new' } }, { env: { PATH: 'new' } }, { env: { FLAG: 7 } },
    { maxConcurrentTurns: 0 }, { maxConcurrentTurns: 65 }, { maxConcurrentTurns: 1.5 }, { secretNames: [sample] },
  ]) {
    await assert.rejects(f.raw('provider.saveInstance', { config: { ...config, ...bad } }),
      (error: Error & { code: string }) => error.code === 'invalid_params' && !error.message.includes(sample));
  }
  assert.deepEqual(await f.call('provider.instances', {}), { instances: [] });
  assert.deepEqual(f.entries(), []);
});

it('FR-PRV-14 版本与帮助按身份隔离，缓存、强制刷新与修改失效，不存原始帮助', async t => {
  const f = providerFixture(t);
  const one = await f.save('A', { driverId: 'codex', args: [] });
  const two = await f.save('B', { driverId: 'claude', args: [] });
  const probe = (id: string, refresh = false) => f.call('provider.probeInstance', { id, refresh });
  const [a, b, c] = await Promise.all([probe(one.id), probe(one.id), probe(two.id)]);
  assert.deepEqual(a, b);
  assert.equal(a.version, '2.6.7');
  assert.equal(a.supports['--profile'], true);
  assert.equal(a.supports['--sandbox'], false);
  assert.equal(c.supports['--include-partial-messages'], false);
  assert.equal(f.entries().length, 4);
  for (const entry of f.entries()) {
    const isCodex = entry.home === one.dataDir;
    assert.equal(entry.home, isCodex ? one.dataDir : two.dataDir);
    assert.equal(entry.cwd, entry.home);
    assert.equal(entry.codex, isCodex ? join(one.dataDir, '.codex') : '');
    assert.equal(entry.claude, isCodex ? '' : join(two.dataDir, '.claude'));
    assert.equal(entry.group, '');
  }
  await f.restart();
  assert.deepEqual(await probe(one.id), a);
  assert.equal(f.entries().length, 4);
  await probe(one.id, true);
  await f.call('provider.saveInstance', { id: two.id, expectedUpdatedAt: two.updatedAt, config: f.config('改名', { driverId: 'claude', args: [] }) });
  await probe(two.id);
  assert.equal(f.entries().length, 8);
  const stored = f.app.orchestrator.store.db.raw.prepare('SELECT version_raw FROM provider_probe_cache').all();
  assert.deepEqual(stored.map(row => row.version_raw), ['2.6.7', '2.6.7']);
});

it('FR-PRV-03 双实例真实子进程的 HOME、临时文件与 XDG 分开，重启恢复原线程配置', async t => {
  const f = providerFixture(t);
  const a = await f.save('A');
  const b = await f.save('B');
  const one = await f.thread(a.id, 'thread-a');
  const two = await f.thread(b.id, 'thread-b');
  await Promise.all([f.send(one.id, '一'), f.send(two.id, '二')]);
  await Promise.all([f.completed(one.id), f.completed(two.id)]);
  assert.equal(f.launches().length, 2);
  for (const p of [a, b]) {
    const entry = f.launches().find(row => row.home === p.dataDir)!;
    assert.equal(entry.group, p.env.MARINA_GROUP);
    assert.equal(entry.data, join(p.dataDir, '.local', 'share'));
    assert.equal(entry.temp, join(p.dataDir, '.tmp'));
  }
  const original = f.app.orchestrator.store.getThreadSpec(one.id);
  assert.ok(original?.resumeSessionId);
  const { instance: updated } = await f.call('provider.saveInstance', {
    id: a.id, expectedUpdatedAt: a.updatedAt, config: f.config('新版A', { args: [] }),
  });
  await f.restart();
  assert.deepEqual(f.app.orchestrator.store.getThreadSpec(one.id), original);
  assert.equal(f.app.orchestrator.getThread(one.id)?.provider.label, updated.label);
  const three = await f.thread(a.id, 'thread-c');
  await Promise.all([f.send(one.id, '恢复'), f.send(three.id, '新会话')]);
  await Promise.all([f.completed(one.id, 2), f.completed(three.id)]);
  assert.equal(f.launches().find(e => e.cwd === three.cwd)?.group, 'group-新版A');
  assert.deepEqual(f.launches().filter(e => e.cwd === one.cwd).map(e => e.group), ['group-A', 'group-A']);
  assert.equal(f.app.orchestrator.store.getThreadSpec(one.id)?.resumeSessionId, original.resumeSessionId);
  await f.restart();
  renameSync(a.dataDir, join(f.root, '旧目录'));
  mkdirSync(a.dataDir);
  await f.send(one.id, '不应送出');
  await f.wait(one.id, 'failed');
  assert.equal(f.launches().length, 4);
  assert.ok(f.events(one.id).some(e => e.type === 'error' && e.message.includes('身份目录')));
});

it('FR-PRV-03 等待解析程序期间实例已被替换或移除，取消创建，不能用旧数据误建线程', async t => {
  const f = providerFixture(t);
  const a = await f.save('工作');
  const input = { providerInstanceId: a.id, cwd: f.folder('project') };
  const pending = f.call('thread.create', input);
  await f.call('provider.removeInstance', { id: a.id, expectedUpdatedAt: a.updatedAt });
  await assert.rejects(pending, { code: 'conflict' });
  assert.equal((await f.call('thread.list', {})).threads.length, 0);
  assert.deepEqual(f.entries(), []);
});
