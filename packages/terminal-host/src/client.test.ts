import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import {
  ForegroundSampler,
  TerminalHost,
  connectTerminalHost,
  ensureTerminalHost,
  listenHost,
  terminalHostPaths,
  type HostExit,
  type OutputFrame,
  type HostSessionSpec,
  type TerminalHostClient,
  type TerminalHostPaths,
} from './index.ts';

/**
 * 这一组测试会真的拉起一个脱离本进程的宿主，经真实的 Unix 套接字跟它说话。
 * 被驱动的是 testing/fake-agent.mjs，用当前这个 Node 的绝对路径启动（本机没有系统级 Node，也没有任何智能体）。
 */

const fakeAgent = fileURLToPath(new URL('./testing/fake-agent.mjs', import.meta.url));
const cleanup: (() => Promise<void>)[] = [];

after(async () => {
  for (const dispose of cleanup.splice(0)) await dispose().catch(() => {});
});

interface TestEnv {
  dataDir: string;
  paths: TerminalHostPaths;
  client: TerminalHostClient;
}

/** 确保宿主在跑，并保证测试结束时让它退出、清掉临时目录。 */
async function startHost(prefix: string, options: { startupTimeoutMs?: number } = {}): Promise<TestEnv> {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const paths = terminalHostPaths(dataDir);
  const client = await ensureTerminalHost({ paths, client: { name: 'test', version: '1.0.0' }, ...options });
  const env: TestEnv = { dataDir, paths, client };
  cleanup.push(() => dispose(env));
  return env;
}

async function dispose(env: TestEnv): Promise<void> {
  await env.client.shutdown().catch(() => {});
  await sleep(150);
  rmSync(env.dataDir, { recursive: true, force: true });
}

function agentSpec(dataDir: string, threadId = 'thread-1'): HostSessionSpec {
  return {
    id: `agent:${threadId}`,
    kind: 'agent',
    threadId,
    command: [process.execPath, fakeAgent],
    cwd: dataDir,
    env: { PATH: process.env.PATH ?? '' },
  };
}

/** 把连接级的退出通知按会话记下来。 */
function trackExits(client: TerminalHostClient): Map<string, HostExit> {
  const exits = new Map<string, HostExit>();
  client.onSessionExit((exit) => exits.set(exit.sessionId, exit));
  return exits;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const text = (frame: OutputFrame): string => Buffer.from(frame.data).toString('utf8');

async function waitFor<T>(probe: () => T | null | undefined | false, what: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== null && value !== undefined && value !== false) return value;
    await sleep(25);
  }
  throw new Error(`等不到：${what}`);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('终端宿主客户端：经真实套接字连接独立的宿主进程', () => {
  it('没有宿主时拉起一个：握手通过，宿主是另一个进程，令牌和套接字只有本用户能用', { timeout: 20_000 }, async () => {
    const { client, paths } = await startHost('thc-start-');
    assert.equal(client.connected, true);
    assert.equal(client.protocol, 1);
    assert.equal(client.host?.name, 'marina-terminal-host');
    assert.equal(client.host?.version, '1.0.0', '宿主把自己的版本报给了主进程');
    assert.notEqual(client.host?.pid, process.pid, '宿主是另一个进程');
    assert.equal(isRunning(client.host?.pid ?? 0), true);
    assert.deepEqual(await client.list(), []);
    assert.equal(statSync(paths.tokenPath).mode & 0o777, 0o600, '令牌文件只有本用户可读写');
    assert.equal(statSync(paths.socketPath).mode & 0o777, 0o600, '套接字只有本用户能连');
    assert.ok(existsSync(paths.logPath), '宿主在数据目录里留了一份日志');
  });

  it('新建会话、写入、收到输出帧、改大小、结束', { timeout: 20_000 }, async () => {
    const { client, dataDir } = await startHost('thc-io-');
    const exits = trackExits(client);
    const frames: OutputFrame[] = [];
    const attached = await client.open(agentSpec(dataDir), { onFrame: (frame) => frames.push(frame) });
    assert.equal(attached.created, true);
    assert.equal(attached.session.kind, 'agent');
    assert.equal(attached.session.alive, true);
    assert.equal(attached.replay.length, 0);

    const banner = await waitFor(() => frames.find((frame) => text(frame).includes('fake-agent ready')), '启动横幅');
    assert.ok(text(banner).includes(`pid=${attached.session.pid}`), '帧来自会话信息里那个进程');
    assert.equal(banner.seq, 1);
    assert.equal(banner.sessionId, attached.session.id);

    await client.write(attached.session.id, 'hello\r');
    const echo = await waitFor(() => frames.find((frame) => text(frame).includes('echo:hello')), '回显');
    assert.ok(echo.seq > banner.seq, '序号接着往下');
    await client.resize(attached.session.id, 90, 30);

    await client.kill(attached.session.id);
    const exit = await waitFor(() => exits.get(attached.session.id), '退出通知');
    assert.equal(exit.sessionId, attached.session.id);
    const listed = (await client.list()).find((session) => session.id === attached.session.id);
    assert.equal(listed?.alive, false);
    assert.equal(typeof listed?.exitedAt, 'number');
    assert.equal(client.connected, true, '会话结束不影响连接本身');
  });

  it('令牌对不上的客户端被拒绝', { timeout: 20_000 }, async () => {
    const { client, paths } = await startHost('thc-token-');
    const otherToken = join(tmpdir(), `thc-other-token-${process.pid}.token`);
    writeFileSync(otherToken, 'not-the-token\n');
    cleanup.push(async () => rmSync(otherToken, { force: true }));
    await assert.rejects(
      connectTerminalHost({ paths: { ...paths, tokenPath: otherToken } }),
      /拒绝了令牌|答不出令牌的题/,
    );
    assert.equal(client.connected, true, '被拒绝的是另一个连接，宿主照常');
  });

  it('令牌文件不在时不去连', { timeout: 20_000 }, async () => {
    const { paths } = await startHost('thc-notoken-');
    await assert.rejects(connectTerminalHost({ paths: { ...paths, tokenPath: join(tmpdir(), 'no-such-marina.token') } }), /找不到终端宿主的令牌文件/);
  });

  it('同一个套接字上不能再起第二个宿主', { timeout: 20_000 }, async () => {
    const { paths } = await startHost('thc-second-');
    const rival = new TerminalHost({
      backend: {
        name: 'never',
        spawn: () => {
          throw new Error('不应该走到这里');
        },
      },
      sampler: new ForegroundSampler(),
      token: 'x',
    });
    await assert.rejects(listenHost({ socketPath: paths.socketPath, host: rival }), /另一个终端宿主已经在监听/);
  });

  it('已经有一个宿主在跑时，ensure 直接复用它，不再拉起第二个', { timeout: 20_000 }, async () => {
    const { paths, client } = await startHost('thc-reuse-');
    const again = await ensureTerminalHost({ paths });
    cleanup.push(() => again.shutdown().catch(() => {}));
    assert.equal(again.host?.pid, client.host?.pid, '是同一个宿主进程');
  });

  it('FR-TRM-07 深目录从命令行切到服务，运行时目录变化后仍能接回同一份终端', { timeout: 20_000 }, async () => {
    const runtime = mkdtempSync(join(tmpdir(), 'th-runtime-'));
    cleanup.push(async () => rmSync(runtime, { recursive: true, force: true }));
    const previous = process.env.XDG_RUNTIME_DIR;
    try {
      process.env.XDG_RUNTIME_DIR = join(runtime, 'one');
      const { client, dataDir } = await startHost('th-' + '项目'.repeat(17));
      assert.ok(Buffer.byteLength(join(dataDir, 'term-host.sock')) > 100);
      const { session } = await client.open(agentSpec(dataDir));
      process.env.XDG_RUNTIME_DIR = join(runtime, 'two');
      const next = await connectTerminalHost({ paths: terminalHostPaths(dataDir) });
      try {
        assert.equal(next.host?.pid, client.host?.pid);
        assert.ok((await next.list()).some(item => item.pid === session.pid && item.alive));
      } finally { next.close(); }
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
    }
  });

  it('FR-TRM-07 升级时仍接回原运行时目录里正在监听的旧版地址', { timeout: 20_000 }, async () => {
    const runtime = mkdtempSync(join(tmpdir(), 'th-old-'));
    const dataDir = join(runtime, '项目'.repeat(18));
    const previous = process.env.XDG_RUNTIME_DIR;
    try {
      process.env.XDG_RUNTIME_DIR = runtime;
      const paths = terminalHostPaths(dataDir, process.platform, runtime);
      const client = await ensureTerminalHost({ paths });
      try {
        const current = terminalHostPaths(dataDir);
        assert.equal(current.socketPath, paths.socketPath);
        const next = await connectTerminalHost({ paths: current });
        try { assert.equal(next.host?.pid, client.host?.pid); } finally { next.close(); }
      } finally {
        await client.shutdown();
        await waitFor(() => !existsSync(paths.pidPath), '旧宿主退出');
      }
    } finally {
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      rmSync(runtime, { recursive: true, force: true });
    }
  });

  it('shutdown 之后宿主退出，套接字文件和 pid 文件被清掉', { timeout: 20_000 }, async () => {
    const { paths, client } = await startHost('thc-stop-');
    const pid = client.host?.pid ?? 0;
    assert.equal(existsSync(paths.pidPath), true);
    assert.match(readLog(paths), /listening/, '宿主启动时在日志里记了一行');
    await client.shutdown();
    assert.equal(client.connected, false);
    await waitFor(() => !existsSync(paths.socketPath) && !existsSync(paths.pidPath), '宿主清掉自己的文件');
    await waitFor(() => !isRunning(pid), '宿主进程退出');
    await assert.rejects(connectTerminalHost({ paths }), /连不上终端宿主|找不到终端宿主的令牌文件/);
    assert.equal(existsSync(paths.tokenPath), true, '令牌留着，下次启动还用它');
  });

  it('套接字的目录建不出来时直接说明原因，不去拉起宿主', { timeout: 20_000 }, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'thc-dead-'));
    cleanup.push(async () => rmSync(dataDir, { recursive: true, force: true }));
    // 套接字路径的上一级是个普通文件。
    const blocker = join(dataDir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    const paths: TerminalHostPaths = { ...terminalHostPaths(dataDir), socketPath: join(blocker, 'term-host.sock') };
    await assert.rejects(ensureTerminalHost({ paths, startupTimeoutMs: 1500 }), /没法为终端宿主准备目录/);
    assert.equal(existsSync(join(dataDir, 'term-host.log')), false, '没有去拉起宿主');
  });

  it('宿主起不来时在给定时间内报错，并带上日志末尾', { timeout: 20_000 }, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'thc-stuck-'));
    const locked = join(tmpdir(), `thc-locked-${process.pid}`);
    cleanup.push(async () => {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });
    // 套接字要放进一个本用户也写不了的目录：目录建好了，但宿主在里面监听不了。
    rmSync(locked, { recursive: true, force: true });
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    const paths: TerminalHostPaths = { ...terminalHostPaths(dataDir), socketPath: join(locked, 'term-host.sock') };
    await assert.rejects(ensureTerminalHost({ paths, startupTimeoutMs: 1500 }), /没有在 1500 毫秒内启动.*宿主日志末尾/);
  });
});

describe('主进程重启后接回原来的终端（FR-TRM-07）', () => {
  it('主进程不告而别之后，新的主进程接上同一个还活着的会话，只补发它没记下的输出', { timeout: 30_000 }, async () => {
    const { client, paths, dataDir } = await startHost('thc-reconnect-');
    const spec = agentSpec(dataDir);

    // 第一个主进程：接上会话，把启动横幅那一帧记下并回执，之后的输出先不记。
    const frames: OutputFrame[] = [];
    const first = await client.ensure(spec, { onFrame: (frame) => frames.push(frame) });
    assert.equal(first.created, true);
    const pid = first.session.pid;
    const banner = await waitFor(() => frames.find((frame) => text(frame).includes('fake-agent ready')), '启动横幅');
    await client.ack(spec.id, banner.seq);
    await client.write(spec.id, 'unacknowledged\r');
    await waitFor(() => frames.find((frame) => text(frame).includes('echo:unacknowledged')), '回显到了');
    await sleep(100);

    // 模拟主进程崩溃：把连接直接掐掉，不告诉宿主。
    client.close();
    await sleep(100);

    // 第二个主进程：连上，看见那个会话还活着，接上去。
    const second = await connectTerminalHost({ paths });
    cleanup.push(() => second.shutdown().catch(() => {}));
    const exits = trackExits(second);
    const listed = (await second.list()).find((session) => session.id === spec.id);
    assert.equal(listed?.alive, true);
    assert.equal(listed?.pid, pid);

    const later: OutputFrame[] = [];
    const reattached = await second.ensure(spec, { onFrame: (frame) => later.push(frame) });
    assert.equal(reattached.created, false, '接上的是原来那个会话，没有另起一个');
    assert.equal(reattached.dropped, 0);
    const replayed = reattached.replay.map(text).join('');
    assert.match(replayed, /echo:unacknowledged/, '没记下的输出补回来了');
    assert.doesNotMatch(replayed, /fake-agent ready/, '已经记下的不重复补发');
    assert.ok(reattached.replay.length > 0 && reattached.replay.every((frame) => frame.seq > banner.seq));
    assert.equal(reattached.replay.at(-1)?.seq, listed?.lastSeq, '补到的最后一帧就是重连前看到的最后一帧');

    // 原终端继续可用，而且背后还是同一个进程。
    await second.write(spec.id, 'pid\r');
    const answer = await waitFor(() => later.find((frame) => text(frame).includes(`pid ${pid}`)), '接上之后还能对话');
    assert.ok(answer.seq > (reattached.replay.at(-1)?.seq ?? 0), '是接上之后新产生的帧');
    await second.write(spec.id, 'exit 3\r');
    const exit = await waitFor(() => exits.get(spec.id), '退出通知');
    assert.equal(exit.exitCode, 3);
    assert.equal((await second.list()).find((session) => session.id === spec.id)?.alive, false);
  });
});

function readLog(paths: TerminalHostPaths): string {
  return existsSync(paths.logPath) ? readFileSync(paths.logPath, 'utf8') : '';
}
