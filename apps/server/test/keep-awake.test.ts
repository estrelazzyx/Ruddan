import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { LOCAL_CONNECTION_SCOPES, type EnvStatus } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { KeepAwake } from '../src/power/keep-awake.ts';
import { linuxSupply, powerCommand, type PowerCommand, type Supply } from '../src/power/system.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { scratch, write } from '../src/workspace/test-helpers.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
// 真实的子进程与管道，绝不调用宿主机的电源管理工具。关闭写端后自行退出。
function helper(source = 'process.stdin.pipe(process.stdout)'): ChildProcess {
  return spawn(process.execPath, ['-e', source], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
}

it('FR-ENV-04 默认关闭，显式开启后只起一个进程，重启恢复设置，关闭服务释放', async t => {
  const dir = scratch('power');
  const children: ChildProcess[] = [];
  const calls: PowerCommand[] = [];
  const start = () => createApp({ dataDir: dir.dir, adapters: new Map(), idleReclaim: false, power: {
    platform: 'darwin', start: command => {
      const child = helper();
      calls.push(command);
      children.push(child);
      return child;
    },
  } });
  let app = start();
  t.after(async () => { try { await app?.close(); } finally { dir.cleanup(); } });
  const patch = (keepAwake: boolean, conn = local) => dispatch(app.ctx, conn, 'settings.update', { patch: { keepAwake } });
  const status = async () => (await dispatch(app.ctx, local, 'env.status', {}) as EnvStatus).keepAwakeState;
  await app.listen(0);
  assert.equal(await status(), 'off');
  await assert.rejects(patch(true, { ...local, scopes: ['env:read'] }), { code: 'permission_denied' });
  assert.equal(children.length, 0);
  await patch(true);
  await waitFor(() => app.getStatus().keepAwakeState === 'acOnly', '系统接受请求');
  await patch(true);
  app.settings.update({ idleReclaimMs: 120_000 });
  assert.deepEqual(calls, [{ file: '/usr/bin/caffeinate', args: ['-s', '-w', String(process.pid)] }]);
  assert.equal(await status(), 'acOnly');
  const disk = JSON.parse(readFileSync(join(dir.dir, 'settings.json'), 'utf8'));
  assert.equal(disk.keepAwake, true);
  assert.equal('keepAwakeState' in disk, false);
  await app.close();
  assert.ok(children[0]?.signalCode || children[0]?.exitCode === 0);
  app = start();
  assert.equal(children.length, 1);
  await app.listen(0);
  await waitFor(() => app.getStatus().keepAwakeState === 'acOnly', '启动时重新申请');
  assert.equal(calls.length, 2);
  await patch(false);
  assert.equal(await status(), 'off');
  await waitFor(() => !!children[1]?.signalCode || children[1]?.exitCode === 0, '关闭开关后释放');
  assert.equal(app.settings.get().keepAwake, false);
});

it('FR-ENV-04 不把旧设置文件中的非布尔值当成开启指令', async t => {
  const dir = scratch('power-bad');
  writeFileSync(join(dir.dir, 'settings.json'), JSON.stringify({ keepAwake: 'false' }));
  let starts = 0;
  const app = createApp({ dataDir: dir.dir, adapters: new Map(), power: {
    platform: 'darwin', start: () => { starts++; return helper(); },
  } });
  t.after(async () => { await app.close(); dir.cleanup(); });
  await app.listen(0);
  assert.equal(starts, 0);
  assert.equal(app.getStatus().keepAwakeState, 'off');
  assert.equal(app.settings.get().keepAwake, false);
});

it('FR-ENV-04 Linux 仅在外接电源且收到抑制器应答后生效，掉电或读取失败立即释放', async t => {
  let source: Supply = 'battery';
  const children: ChildProcess[] = [];
  const calls: PowerCommand[] = [];
  const service = new KeepAwake({ platform: 'linux', pollMs: 10, supply: async () => source,
    start: cmd => { const child = helper(); children.push(child); calls.push(cmd); return child; } });
  t.after(() => service.close());
  service.setEnabled(true);
  await waitFor(() => service.state === 'battery', '仅用电池');
  assert.equal(calls.length, 0);
  source = 'ac';
  await waitFor(() => service.state === 'active', '申请保持唤醒');
  assert.equal(calls[0]?.file, '/usr/bin/systemd-inhibit');
  assert.ok(calls[0]?.args.includes('--what=idle'));
  assert.equal(calls[0]?.args.at(-1), '/bin/cat');
  await delay(40);
  assert.equal(calls.length, 1);
  source = 'unknownPower';
  await waitFor(() => service.state === 'unknownPower' && children[0]?.exitCode === 0, '读数不明时放行休眠');
  source = 'ac';
  await waitFor(() => service.state === 'active', '恢复接电');
  source = 'battery';
  await waitFor(() => service.state === 'battery' && children[1]?.exitCode === 0, '拔电释放');
  assert.equal(children.length, 2);
  await service.close();
  source = 'ac';
  await delay(40);
  assert.equal(service.state, 'off');
  assert.equal(children.length, 2);
});

it('FR-ENV-04 Linux 读取多个电源，不把外设、损坏值或不可读状态判为接电', async t => {
  const dir = scratch('power-supply');
  t.after(() => dir.cleanup());
  const supply = () => linuxSupply(dir.dir, async () => 'unknownPower');
  const field = (name: string, key: string, value: string) => write(join(dir.dir, name, key), value + '\n');
  assert.equal(await supply(), 'unknownPower');
  assert.equal(await linuxSupply(dir.dir, async () => 'ac'), 'ac');
  field('phone', 'scope', 'Device');
  field('phone', 'type', 'USB');
  field('phone', 'online', '1');
  assert.equal(await supply(), 'unknownPower');
  field('BAT0', 'type', 'Battery');
  field('BAT0', 'status', 'Discharging');
  field('ADP0', 'type', 'Mains');
  field('ADP0', 'online', '1');
  assert.equal(await supply(), 'battery');
  field('BAT0', 'status', 'Full');
  assert.equal(await supply(), 'ac');
  field('ADP0', 'online', '0');
  assert.equal(await supply(), 'battery');
  field('ADP0', 'online', 'unknown');
  assert.equal(await supply(), 'unknownPower');
  field('BAT0', 'status', 'Charging');
  assert.equal(await supply(), 'ac');
  field('BAT0', 'present', '0');
  assert.equal(await supply(), 'unknownPower');
  assert.equal(await linuxSupply(join(dir.dir, 'missing'), async () => 'ac'), 'unknownPower');
  assert.equal(existsSync(join(dir.dir, 'missing')), false);
});

it('FR-ENV-04 关闭后旧的电源读取结果作废，不留下进程或覆盖新状态', async t => {
  let release!: (value: Supply) => void;
  const old = new Promise<Supply>(resolve => { release = resolve; });
  let n = 0, started = 0;
  const service = new KeepAwake({ platform: 'linux', supply: () => ++n === 1 ? old : Promise.resolve('battery'),
    start: () => { started++; return helper(); } });
  t.after(() => service.close());
  service.setEnabled(true);
  service.setEnabled(false);
  service.setEnabled(true);
  await waitFor(() => service.state === 'battery', '重新开启时的实际电源');
  release('ac');
  await delay(20);
  assert.equal(service.state, 'battery');
  assert.equal(started, 0);
});

it('FR-ENV-04 Windows 持续读取同一辅助进程的供电状态，兼容分片和换行', async t => {
  const cmd = powerCommand('win32')!;
  assert.match(cmd.file, /\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.ok(cmd.args.includes('-NoProfile'));
  assert.ok(cmd.args.includes('-NonInteractive'));
  assert.match(cmd.args.at(-1)!, /SetThreadExecutionState/);
  assert.match(cmd.args.at(-1)!, /GetSystemPowerStatus/);
  let child!: ChildProcess;
  const service = new KeepAwake({ platform: 'win32', start: () => { child = helper(); return child; } });
  t.after(() => service.close());
  service.setEnabled(true);
  child.stdin!.write('bat');
  await delay(15);
  assert.equal(service.state, 'checking');
  child.stdin!.write('tery\r\n');
  await waitFor(() => service.state === 'battery', '电池供电');
  child.stdin!.write('unknownPower\r\nactive\r\n');
  await waitFor(() => service.state === 'active', '外接电源');
  await service.close();
  assert.equal(service.state, 'off');
});

it('FR-ENV-04 找不到工具、进程早退或未就绪时不虚报成功，可自动重试和关闭', async t => {
  const dir = scratch('power-fail');
  let n = 0;
  const service = new KeepAwake({ platform: 'linux', retryMs: 80, pollMs: 20,
    supply: async () => 'ac', start: () => {
      if (++n === 1) return spawn(join(dir.dir, 'missing-program'), [], { stdio: 'pipe' });
      if (n === 2) return helper('process.exit(1)');
      return helper();
    } });
  t.after(async () => { await service.close(); dir.cleanup(); });
  service.setEnabled(true);
  await waitFor(() => service.state === 'unavailable', '不可用');
  await waitFor(() => n === 3 && service.state === 'active', '失败后恢复');
  service.setEnabled(false);
  await delay(100);
  assert.equal(n, 3);
  const silent = new KeepAwake({ platform: 'win32', startupMs: 20, start: () => helper() });
  t.after(() => silent.close());
  silent.setEnabled(true);
  await waitFor(() => silent.state === 'unavailable', '启动超时');
  const unsupported = new KeepAwake({ platform: 'freebsd', start: () => { throw new Error('不应执行'); } });
  unsupported.setEnabled(true);
  assert.equal(unsupported.state, 'unsupported');
  await unsupported.close();
});
