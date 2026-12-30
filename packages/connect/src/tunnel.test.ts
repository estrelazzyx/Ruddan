import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createBackoff } from '@marina/client-runtime';
import { buildSshCommand, canConnect, createSshTunnel, createTunnelManager, type SshTunnel, type TunnelEvent } from './index.ts';
import type { ChildLike, SpawnLike } from './system-adapters.ts';
import { until } from './testing.ts';
import { ConnectError, type Route } from './types.ts';

interface FakeChild extends ChildLike {
  command: string;
  args: readonly string[];
  killed: string | undefined;
  exit(code: number | null, signal?: string | null): void;
  fail(message: string): void;
  /** 往 stderr 上写一句，就像真的 ssh 报错。 */
  say(text: string): void;
}

function createFakeChild(command: string, args: readonly string[]): FakeChild {
  const exitHandlers: Array<(code: number | null, signal: string | null) => void> = [];
  const errorHandlers: Array<(error: Error) => void> = [];
  const stderrHandlers: Array<(chunk: Buffer) => void> = [];
  const child: FakeChild = {
    pid: 4242,
    killed: undefined,
    command,
    args,
    stderr: { on: (_event, listener) => stderrHandlers.push(listener) },
    on: (event, listener) => {
      if (event === 'exit') exitHandlers.push(listener as (code: number | null, signal: string | null) => void);
      else errorHandlers.push(listener as (error: Error) => void);
    },
    kill: (signal) => {
      child.killed = signal;
    },
    exit: (code, signal = null) => {
      for (const handler of exitHandlers) handler(code, signal);
    },
    fail: (message) => {
      for (const handler of errorHandlers) handler(new Error(message));
    },
    say: (text) => {
      for (const handler of stderrHandlers) handler(Buffer.from(text, 'utf8'));
    },
  };
  return child;
}

function fakeSsh(): { spawn: SpawnLike; children: FakeChild[] } {
  const children: FakeChild[] = [];
  return {
    children,
    spawn: (command, args) => {
      const child = createFakeChild(command, args);
      children.push(child);
      return child;
    },
  };
}

const tunnels: SshTunnel[] = [];
const directories: string[] = [];
after(() => {
  for (const tunnel of tunnels) tunnel.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** 真实的定时器，都很短：这里测的是状态机走不走得通，不是退避算法。 */
const fast = { backoff: createBackoff({ baseMs: 15, capMs: 15, random: () => 0.5 }), pollMs: 5, startTimeoutMs: 80 };
const target = { host: 'home.example.com', user: 'me' };

/** 假的 ssh 不会真的监听端口，所以默认假装「本机端口已经有人听了」；要测「一直没通」时再换掉它。 */
function makeTunnel(options: Partial<Parameters<typeof createSshTunnel>[0]> = {}): SshTunnel {
  const tunnel = createSshTunnel({ target, ...fast, localPort: 40_123, canConnect: async () => true, ...options });
  tunnels.push(tunnel);
  return tunnel;
}

describe('SSH 隧道的命令行', () => {
  it('只绑回环、不交互、严格核对主机密钥、转发失败就退出；端口与目标写得明白', () => {
    const { command, args } = buildSshCommand({ ...target, port: 2222, remotePort: 48000 }, 40123);
    assert.equal(command, 'ssh');
    assert.equal(args[0], '-N');
    assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('ExitOnForwardFailure=yes'));
    assert.ok(args.includes('ConnectTimeout=10'));
    assert.deepEqual(args.slice(-3), ['-p', '2222', 'me@home.example.com']);
    const forward = args[args.indexOf('-L') + 1];
    assert.equal(forward, '127.0.0.1:40123:127.0.0.1:48000');
    // 绝不出现的东西：关闭主机密钥核对、首次自动信任、交互式问口令、绑定所有地址。
    const text = args.join(' ');
    assert.equal(/StrictHostKeyChecking=(no|accept-new|off)/.test(text), false);
    assert.equal(/BatchMode=no/.test(text), false);
    assert.equal(/0\.0\.0\.0/.test(text), false);
    assert.equal(buildSshCommand({ host: 'h' }, 1).args.at(-1), 'h', '没给用户名就只写主机');
    assert.equal(buildSshCommand({ host: 'h' }, 1).args.includes('-p'), false, '默认端口不用写');
  });
});

describe('SSH 隧道的状态机', () => {
  it('起来了：本机端口有人听了就是通了，地址在回环上', async () => {
    const ssh = fakeSsh();
    const tunnel = makeTunnel({ spawn: ssh.spawn });
    tunnel.start();
    assert.equal(tunnel.state(), 'starting');
    assert.equal(await until(() => tunnel.state() === 'up'), true);
    assert.equal(tunnel.url(), 'ws://127.0.0.1:40123/rpc');
    assert.equal(tunnel.attempt(), 1);
    assert.equal(ssh.children.length, 1);
    assert.equal(ssh.children[0]?.killed, undefined);
    assert.equal(await tunnel.ready(), 'ws://127.0.0.1:40123/rpc');
    // 已经通了再 start 不重复起。
    tunnel.start();
    assert.equal(ssh.children.length, 1);
  });

  it('ssh 意外退出：进入重试，按退避再起一次；等在 ready 上的人等到它重新通了', async () => {
    const ssh = fakeSsh();
    const tunnel = makeTunnel({ spawn: ssh.spawn });
    const events: TunnelEvent[] = [];
    tunnel.onState((event) => events.push(event));
    tunnel.start();
    assert.equal(await until(() => tunnel.state() === 'up'), true);
    const waiting = tunnel.ready();
    ssh.children[0]?.say('client_loop: send disconnect: Broken pipe\n');
    ssh.children[0]?.exit(255, null);
    assert.equal(tunnel.state(), 'retrying');
    assert.match(tunnel.detail() ?? '', /退出码 255.*Broken pipe/);
    assert.equal(await until(() => tunnel.state() === 'up'), true);
    assert.equal(ssh.children.length, 2, '重新起了一个');
    assert.equal(tunnel.attempt(), 2);
    assert.equal(await waiting, 'ws://127.0.0.1:40123/rpc');
    assert.deepEqual(
      events.map((event) => event.state),
      ['starting', 'up', 'retrying', 'starting', 'up'],
    );
  });

  it('主机密钥不认识：停下来等用户处理（failed），说清楚该做什么；不再自己重试', async () => {
    const ssh = fakeSsh();
    let listening = false;
    const tunnel = makeTunnel({ spawn: ssh.spawn, canConnect: async () => listening });
    tunnel.start();
    ssh.children[0]?.say('me@home.example.com: Permission denied (publickey).\r\nHost key verification failed.\r\n');
    ssh.children[0]?.exit(255, null);
    assert.equal(await until(() => tunnel.state() === 'failed'), true);
    assert.match(tunnel.detail() ?? '', /不替你首次信任.*ssh 说：Host key verification failed/);
    assert.equal(tunnel.url(), null);
    await assert.rejects(tunnel.ready(), (error: unknown) => error instanceof ConnectError && error.code === 'tunnel' && error.permanent === true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(ssh.children.length, 1, '没有再起');
    // 用户处理好之后可以用起来：start 会重新试。
    listening = true;
    tunnel.start();
    assert.equal(await until(() => tunnel.state() === 'up'), true);
    assert.equal(ssh.children.length, 2);
  });

  it('没装 ssh（起不来）：failed，提示装 OpenSSH 客户端', async () => {
    const ssh = fakeSsh();
    const tunnel = makeTunnel({ spawn: ssh.spawn });
    tunnel.start();
    ssh.children[0]?.fail('spawn ssh ENOENT');
    assert.equal(tunnel.state(), 'failed');
    assert.match(tunnel.detail() ?? '', /起不了 ssh.*ENOENT/);
    await assert.rejects(tunnel.ready());
  });

  it('对方连不上（端口不通、主机名解析不了）：同样停下来告诉用户，不一遍遍去敲', async () => {
    for (const [stderr, expected] of [
      ['ssh: connect to host home.example.com port 22: Connection refused', /连不上对方的 SSH 端口/],
      ['ssh: Could not resolve hostname home.example.com: Name or service not known', /解析不了对方的主机名/],
    ] as const) {
      const ssh = fakeSsh();
      const tunnel = makeTunnel({ spawn: ssh.spawn, canConnect: async () => false });
      tunnel.start();
      ssh.children[0]?.say(stderr);
      ssh.children[0]?.exit(255, null);
      assert.equal(await until(() => tunnel.state() === 'failed'), true, stderr);
      assert.match(tunnel.detail() ?? '', expected);
      tunnel.stop();
    }
  });

  it('起来了但隧道一直没通：到时间就收掉它，进入重试', async () => {
    const ssh = fakeSsh();
    const tunnel = makeTunnel({ spawn: ssh.spawn, canConnect: async () => false });
    tunnel.start();
    assert.equal(await until(() => tunnel.state() === 'retrying'), true);
    assert.match(tunnel.detail() ?? '', /隧道没有通/);
    assert.equal(ssh.children[0]?.killed, 'SIGTERM');
    assert.equal(await until(() => ssh.children.length === 2, 2_000), true, '重试时换了一个新的');
    tunnel.stop();
  });

  it('stop：收掉 ssh、清掉定时器、等在 ready 上的人得到明确的拒绝', async () => {
    const ssh = fakeSsh();
    let listening = false;
    const tunnel = makeTunnel({ spawn: ssh.spawn, canConnect: async () => listening });
    tunnel.start();
    const waiting = tunnel.ready();
    assert.equal(tunnel.state(), 'starting');
    tunnel.stop();
    assert.equal(tunnel.state(), 'stopped');
    assert.equal(tunnel.url(), null);
    assert.equal(tunnel.attempt(), 0);
    assert.equal(ssh.children[0]?.killed, 'SIGTERM');
    await assert.rejects(waiting, (error: unknown) => error instanceof ConnectError && error.code === 'tunnel');
    // stop 之后再没有新的东西起来。
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(ssh.children.length, 1);
    assert.equal(tunnel.state(), 'stopped');
    listening = true;
    tunnel.start();
    assert.equal(await until(() => tunnel.state() === 'up'), true, '停了之后还能再起');
  });

  it('ready() 在还没起的时候会先起；自己停的退出不算故障', async () => {
    const ssh = fakeSsh();
    const tunnel = makeTunnel({ spawn: ssh.spawn });
    assert.equal(await tunnel.ready(), 'ws://127.0.0.1:40123/rpc');
    tunnel.stop();
    // 旧进程在 stop 之后才报退出：不会再触发重试。
    ssh.children[0]?.exit(null, 'SIGTERM');
    ssh.children[0]?.exit(1, null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(tunnel.state(), 'stopped');
    assert.equal(ssh.children.length, 1);
  });
});

describe('隧道管理：一条 SSH 路由一条', () => {
  const route = (id: string): Route => ({ id, environmentId: 'env-1', kind: 'ssh', url: null, ssh: target, label: null });

  it('waitFor 按需起隧道并等它通；同一条路由复用同一条隧道', async () => {
    const ssh = fakeSsh();
    const manager = createTunnelManager({ ...fast, spawn: ssh.spawn, localPortFor: () => 40_200, canConnect: async () => true });
    assert.equal(manager.urlOf(route('a')), null);
    assert.equal(await manager.waitFor(route('a')), 'ws://127.0.0.1:40200/rpc');
    assert.equal(await manager.waitFor(route('a')), 'ws://127.0.0.1:40200/rpc');
    assert.equal(ssh.children.length, 1);
    assert.equal(manager.urlOf(route('a')), 'ws://127.0.0.1:40200/rpc');
    assert.deepEqual(manager.list().map((item) => [item.routeId, item.state]), [['a', 'up']]);
    assert.equal(await manager.waitFor({ ...route('b'), ssh: undefined }), null, '没有 SSH 目标的不是隧道路由');
    manager.stopAll();
    assert.equal(manager.urlOf(route('a')), null);
    assert.equal(ssh.children[0]?.killed, 'SIGTERM');
  });

  it('隧道停下来等用户处理时 waitFor 回 null；下一次 waitFor 重新试一遍', async () => {
    const ssh = fakeSsh();
    let listening = false;
    const manager = createTunnelManager({ ...fast, spawn: ssh.spawn, localPortFor: () => 40_201, canConnect: async () => listening });
    const failing = manager.waitFor(route('a'));
    await until(() => ssh.children.length === 1);
    ssh.children[0]?.say('Host key verification failed.');
    ssh.children[0]?.exit(255, null);
    assert.equal(await failing, null);
    // 用户核对完指纹之后再来：重新起，这次通了。
    listening = true;
    const again = manager.waitFor(route('a'));
    await until(() => ssh.children.length === 2);
    assert.equal(await again, 'ws://127.0.0.1:40201/rpc');
    manager.stop('a');
  });

  it('等不到就回 null，不一直挂着', async () => {
    const ssh = fakeSsh();
    const manager = createTunnelManager({ ...fast, spawn: ssh.spawn, canConnect: async () => false, localPortFor: () => 40_202 });
    assert.equal(await manager.waitFor(route('a'), 100), null);
    manager.stopAll();
  });
});

describe('经真实的子进程（一个冒充 ssh 的脚本）', () => {
  it('它照着 -L 的参数在回环上监听；隧道通了之后那个端口真的能连上，停了就没了', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'marina-connect-ssh-'));
    directories.push(directory);
    const script = join(directory, 'fake-ssh.mjs');
    writeFileSync(
      script,
      [
        "import { createServer } from 'node:net';",
        "const args = process.argv.slice(2);",
        "const spec = args[args.indexOf('-L') + 1];",
        "const local = Number(spec.split(':')[1]);",
        "if (!spec.startsWith('127.0.0.1:')) process.exit(3);",
        "const server = createServer((socket) => socket.on('data', (data) => socket.write(data)));",
        "server.listen(local, '127.0.0.1');",
        '',
      ].join('\n'),
      'utf8',
    );
    const wrapper = join(directory, 'ssh');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
    chmodSync(wrapper, 0o755);

    const port = await new Promise<number>((resolve, reject) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        const chosen = typeof address === 'object' && address !== null ? address.port : 0;
        probe.close(() => (chosen === 0 ? reject(new Error('没有端口')) : resolve(chosen)));
      });
    });
    assert.equal(await canConnect(port), false, '开始之前没有人在听');

    const tunnel = createSshTunnel({ target, command: wrapper, localPort: port, pollMs: 10, startTimeoutMs: 8_000 });
    tunnels.push(tunnel);
    assert.equal(await tunnel.ready(), `ws://127.0.0.1:${port}/rpc`);
    assert.equal(await canConnect(port), true);
    // 真的有东西在转：连上去写什么回什么。
    const echoed = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.setTimeout(2_000, () => reject(new Error('没有回音')));
      socket.on('connect', () => socket.write('marina'));
      socket.on('data', (data) => {
        resolve(data.toString('utf8'));
        socket.destroy();
      });
      socket.on('error', reject);
    });
    assert.equal(echoed, 'marina');
    tunnel.stop();
    assert.equal(await until(async () => !(await canConnect(port)), 3_000), true, '停了之后端口空出来');
  });
});
