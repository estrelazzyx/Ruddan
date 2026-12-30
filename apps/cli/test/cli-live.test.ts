/**
 * 对着真实的服务端跑整条链路（内核的 apps/server，不是假的）：
 *
 *   本机：POST /api/rpc（内核在回环监听上给脚本与命令行留的入口）
 *   远程：内核的远程网关（只绑回环地址）→ 第一次 hello → env.describe 核对 → 换票据 → 交票据 → 第二次 hello
 *
 * 命令行每个命令都是真的起一个进程来跑（node apps/cli/src/main.ts），和用户敲的是同一条路。
 * 所以这里过了，说明 @marina/remote-auth、client-runtime、connect 与命令行在内核面前是一致的。
 *
 * 服务端用 createApp 在本进程里起，并且把远程网关绑到回环地址：测试不会把这台机器的控制面暴露到网络上。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createApp, type App } from '../../server/src/app.ts';

const cliEntry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const TIMEOUT = 180_000;

interface Result {
  code: number;
  out: string;
  err: string;
  json: Record<string, any> | null;
}

let base = '';
let home = '';
let app: App | null = null;
let localUrl = '';
let localPort = 0;
let remoteUrl = '';
let environmentId = '';
let environmentName = '';

async function rpc(url: string, method: string, params?: unknown): Promise<Record<string, any>> {
  const response = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  return (await response.json()) as Record<string, any>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, what: string, limit = 15_000): Promise<void> {
  const deadline = Date.now() + limit;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`等了太久：${what}`);
    await sleep(50);
  }
}

/** 像用户那样运行 ruddan。每个命令一个进程。 */
function cli(args: string[], env: Record<string, string> = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: repoRoot,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        TMPDIR: process.env['TMPDIR'] ?? '/tmp',
        MARINA_HOME: home,
        MARINA_URL: localUrl,
        MARINA_PORT: String(localPort),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      err += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 40_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      const trimmed = out.trim();
      const json = trimmed.startsWith('{') && !trimmed.includes('\n') ? (JSON.parse(trimmed) as Record<string, any>) : null;
      resolve({ code: code ?? -1, out, err, json });
    });
  });
}

/**
 * 跑一条 --json 命令并断言它办成了。回执里的 data 原样返回，「下一步」挂在 next 上
 * （回执里它与 data 平级：{ ok, command, data, next }）。
 */
async function ok(args: string[], env: Record<string, string> = {}): Promise<Record<string, any>> {
  const result = await cli([...args, '--json'], env);
  assert.equal(result.json?.['ok'], true, `ruddan ${args.join(' ')}\n${result.out}${result.err}`);
  assert.equal(result.code, 0);
  assert.equal(result.err, '');
  assert.deepEqual(Object.keys(result.json ?? {}).sort(), ['command', 'data', 'next', 'ok'], '回执的形状是固定的');
  return { ...((result.json?.['data'] as Record<string, any> | undefined) ?? {}), next: (result.json?.['next'] as string[]) ?? [] };
}

/** 跑一条 --json 命令并断言它没办成，给出错误码。 */
async function fails(expected: string, args: string[], env: Record<string, string> = {}): Promise<{ code: string; message: string; next: string[] }> {
  const result = await cli([...args, '--json'], env);
  assert.equal(result.code, 1, `ruddan ${args.join(' ')}\n${result.out}${result.err}`);
  assert.equal(result.json?.['ok'], false);
  const error = result.json?.['error'] as { code: string; message: string };
  assert.equal(error.code, expected, error.message);
  return { ...error, next: result.json?.['next'] as string[] };
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'marina-cli-live-'));
  home = join(base, 'home');
  app = createApp({ dataDir: join(base, 'server'), staticDir: null, knownBinaries: [], remoteBind: '127.0.0.1', remotePort: 0 });
  const listening = await app.listen(0);
  localUrl = listening.url;
  localPort = Number(new URL(localUrl).port);
  environmentId = app.getStatus().environmentId;
  environmentName = app.getStatus().name;
  // 打开「网络访问」要二次确认（FR-ENV-05）：第一次回 confirmation_required，带上它回的凭据再发一次。
  const first = await rpc(localUrl, 'settings.update', { patch: { networkAccess: true } });
  assert.equal(first['error']?.['code'], 'confirmation_required');
  const second = await rpc(localUrl, 'settings.update', { patch: { networkAccess: true }, confirmToken: first['error']['data']['confirmToken'] });
  assert.equal(second['error'], undefined);
  await waitFor(() => app?.getStatus().remote !== null && (app?.getStatus().remote?.port ?? 0) > 0, '远程网关没有起来');
  remoteUrl = `ws://127.0.0.1:${app?.getStatus().remote?.port ?? 0}/rpc`;
});

after(async () => {
  await app?.close();
  if (base !== '') rmSync(base, { recursive: true, force: true });
});

describe('命令行对着真实的服务端', () => {
  it(
    '本机与远程两条路都通：配对、握手、作用域逐个方法校验、审批、吊销、凭据与路由的保存',
    { timeout: TIMEOUT },
    async () => {
      // ---------- 本机：POST /api/rpc ----------
      const status = await ok(['env', 'status']);
      assert.equal(status['environmentId'], environmentId);
      assert.equal(status['networkAccess'], true);
      assert.equal(status['remote']['port'], Number(new URL(remoteUrl).port));
      assert.match(String(status['dataDir']), /server$/);

      // ---------- 探测与登记一个地址（不发任何凭据） ----------
      const probed = await ok(['env', 'probe', remoteUrl]);
      assert.equal(probed['ok'], true);
      assert.equal(probed['environmentId'], environmentId);
      assert.equal(probed['name'], environmentName);
      assert.ok(Math.abs(probed['clockSkewMs']) < 3_000);
      const added = await ok(['env', 'add', remoteUrl, '--name', '本机的远程网关']);
      assert.equal(added['environmentId'], environmentId);
      assert.equal(added['paired'], false, '还没有配对');
      assert.match(String(added['routes'][0]['description']), /ws:\/\/127\.0\.0\.1:/);
      const listed = await ok(['env', 'list']);
      assert.equal(listed['environments'].length, 1);
      assert.equal(listed['environments'][0]['paired'], false);

      // 没配对就去连：说清楚要先配对，而不是报一堆连接错误。
      const notPaired = await fails('not_paired', ['--url', remoteUrl, 'thread', 'list']);
      assert.match(notPaired.next.join(' '), /ruddan pair redeem/);

      // ---------- 配对码 ----------
      const grant = await ok(['pair', 'create', '--role', 'viewer', '--base-url', localUrl]);
      assert.match(grant['code'], /^[0-9A-Z]{10}$/);
      assert.equal(grant['url'], `${localUrl}/#pair=${grant['code']}`);
      assert.equal(grant['role'], 'viewer');
      assert.deepEqual(grant['scopes'], ['env:read', 'thread:read']);
      assert.equal(grant['requireApproval'], false);
      assert.ok(grant['expiresAt'] - Date.now() > 9 * 60_000, '有效期 10 分钟');

      // 配对码不对：被拒，重试没有用；错误信息里没有配对码。
      const wrong = await fails('pairing_rejected', ['pair', 'redeem', 'ZZZZZ-ZZZZZ', '--url', remoteUrl]);
      assert.equal(wrong.message.includes('ZZZZZ'), false);

      // ---------- 用配对链接配对（走真实的远程网关） ----------
      const paired = await ok(['pair', 'redeem', grant['url'], '--url', remoteUrl, '--name', '测试手机']);
      assert.equal(paired['status'], 'paired');
      assert.equal(paired['environmentId'], environmentId);
      assert.equal(paired['environmentName'], '本机的远程网关', '用环境簿里已有的名字');
      assert.equal(paired['deviceName'], '测试手机');
      assert.equal(paired['role'], 'viewer');
      assert.deepEqual(paired['scopes'], ['env:read', 'thread:read']);
      assert.ok(paired['next'].some((line: string) => /ruddan --env/.test(line)));

      // ---------- 远程：握手之后调方法 ----------
      const threads = await ok(['--env', '本机', 'thread', 'list']);
      assert.deepEqual(threads['threads'], []);
      const inbox = await ok(['--env', '本机', 'inbox', 'list']);
      assert.equal(inbox['revision'] >= 0, true);
      const remoteStatus = await ok(['--env', '本机', 'env', 'status']);
      assert.equal(remoteStatus['route'], remoteUrl);
      assert.deepEqual(remoteStatus['scopes'], ['env:read', 'thread:read'], '作用域取自第二次 hello');
      assert.equal(remoteStatus['name'], environmentName);
      assert.ok(Math.abs(remoteStatus['clockSkewMs']) < 3_000);

      // 作用域逐个方法校验（FR-RMT-06）：只读设备连上了，也调不动要写权限的方法。
      const denied = await fails('permission_denied', ['--env', '本机', 'rpc', 'thread.create', '{"title":"不许建"}', '--write']);
      assert.equal(denied.message.includes('不许建'), false, '错误信息不回显参数内容也没关系，但绝不回显凭据');
      await fails('permission_denied', ['--env', '本机', 'pair', 'list']);

      // 本机那一条路（POST /api/rpc）不受作用域限制：持有全部作用域。
      const devices = await ok(['pair', 'list']);
      assert.equal(devices['devices'].length, 1);
      assert.equal(devices['devices'][0]['name'], '测试手机');
      assert.equal(devices['devices'][0]['role'], 'viewer');
      assert.equal(devices['devices'][0]['state'], 'active');
      assert.equal(devices['sessions'].length, 1);

      // ---------- 需要审批（FR-RMT-12） ----------
      const strict = await ok(['pair', 'create', '--approval']);
      assert.equal(strict['requireApproval'], true);
      const pending = await ok(['pair', 'redeem', strict['code'], '--url', remoteUrl, '--name', '新手机']);
      assert.equal(pending['status'], 'pending');
      assert.match(pending['next'][0], /ruddan pair claim/);
      const waiting = await ok(['pair', 'list']);
      assert.equal(waiting['devices'].find((device: Record<string, any>) => device['name'] === '新手机')?.['state'], 'pending');
      assert.match(waiting['next'][0], /等审批/);
      const stillWaiting = await fails('pending_approval', ['pair', 'claim', '--url', remoteUrl]);
      assert.match(stillWaiting.next[0] ?? '', /共享与访问/);
      await ok(['pair', 'approve', '新手机']);
      const claimed = await ok(['pair', 'claim', '--url', remoteUrl]);
      assert.equal(claimed['status'], 'paired');
      assert.equal(claimed['deviceName'], '新手机');
      assert.equal(claimed['role'], 'controller');
      const controller = await ok(['--env', '本机', 'env', 'status']);
      // 完全控制 = 五个业务作用域。管理配对的作用域不在任何角色预设里（契约 SCOPES 的说明）。
      assert.deepEqual([...controller['scopes']].sort(), ['env:read', 'provider:read', 'thread:read', 'thread:write', 'terminal:operate'].sort(), '批准之后这台设备用的是新手机那一份凭据：完全控制');
      assert.equal(controller['scopes'].includes('session:manage'), false);

      // ---------- 吊销（FR-RMT-09） ----------
      const before = await ok(['--env', '本机', 'thread', 'list']);
      assert.equal(before['threads'].length, 0);
      const revoked = await ok(['pair', 'revoke', '新手机']);
      assert.equal(revoked['revoked'], '新手机');
      const gone = await fails('session_rejected', ['--env', '本机', 'thread', 'list']);
      assert.match(gone.message, /重新配对/);

      // ---------- 忘掉这个环境：连同凭据 ----------
      const removed = await ok(['env', 'rm', '本机']);
      assert.equal(removed['credentialDeleted'], true);
      const credentialsPath = join(home, 'data', 'client', 'credentials.json');
      const bookPath = join(home, 'data', 'client', 'environments.json');
      assert.equal(statSync(credentialsPath).mode & 0o077, 0, '凭据库只有本人可读写');
      const credentials = JSON.parse(readFileSync(credentialsPath, 'utf8')) as { credentials: unknown[]; pending: unknown[] };
      assert.deepEqual(credentials.credentials, []);
      assert.equal(/token|privateKey|pendingToken/.test(readFileSync(bookPath, 'utf8')), false, '环境簿里没有任何秘密');
    },
  );

  it('给人看的输出与 --json 说的是同一件事', { timeout: TIMEOUT }, async () => {
    const human = await cli(['env', 'status']);
    assert.equal(human.code, 0);
    assert.equal(human.json, null);
    assert.match(human.out, /^环境\s+/m);
    assert.match(human.out, /网络访问\s+已打开/);
    assert.match(human.out, /下一步：/);
    const listed = await cli(['env', 'list']);
    assert.equal(listed.code, 0);
    assert.match(listed.out, /当前环境|还没有记住任何环境/);
    const usage = await cli(['thread', 'list', '--limit', 'x']);
    assert.equal(usage.code, 2);
    assert.match(usage.err, /--limit 要是/);
  });

  it('服务端没在运行时说的话是对的（把端口指向一个没人听的地方）', { timeout: TIMEOUT }, async () => {
    const result = await cli(['thread', 'list', '--json'], { MARINA_URL: 'http://127.0.0.1:1', MARINA_PORT: '1' });
    assert.equal(result.code, 1);
    assert.equal(result.json?.['error']?.['code'], 'not_running');
    const remote = await cli(['env', 'probe', 'ws://127.0.0.1:1/rpc', '--json']);
    assert.equal(remote.code, 1);
    assert.equal(remote.json?.['error']?.['code'], 'unreachable');
    assert.match(remote.json?.['error']?.['message'], /没有接受连接/);
  });
});
