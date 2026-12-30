import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { ProviderEvent, StartSessionInput } from '@marina/provider-core';
import { PTY_CAPABILITIES } from '@marina/provider-pty';
import { agentSessionId, createHostPtyAdapter, type TerminalHostLike } from './host-pty-adapter.ts';
import type { Attached, HostExit, OutputFrame, StreamHandlers } from './client.ts';
import type { EnsureReplay, HostSessionSpec } from './protocol.ts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

/** 一个假的宿主客户端：只实现驱动用到的那几样，帧和退出由测试触发。 */
class FakeHost implements TerminalHostLike {
  connected = true;
  readonly ensures: HostSessionSpec[] = [];
  /** 每次 ensure 要求的补发方式，和 ensures 一一对应。 */
  readonly replays: EnsureReplay[] = [];
  readonly writes: { sessionId: string; data: Uint8Array }[] = [];
  readonly resizes: { sessionId: string; cols: number; rows: number }[] = [];
  readonly kills: string[] = [];
  readonly acks: { sessionId: string; seq: number }[] = [];
  /** 设成非 null 时，下一次 ensure 抛这个错。 */
  failNext: Error | null = null;
  /** 设了之后，ensure 的应答里带上这些内容（用来模拟补发和丢帧）。 */
  attachResult: Partial<Pick<Attached, 'replay' | 'dropped' | 'created'>> = {};
  private nextPid = 5000;
  private readonly streams = new Map<string, StreamHandlers>();
  private readonly closeListeners = new Set<(reason: string) => void>();

  async ensure(spec: HostSessionSpec, handlers: StreamHandlers, replay: EnsureReplay = 'acked'): Promise<Attached> {
    if (this.failNext !== null) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    this.ensures.push(spec);
    this.replays.push(replay);
    const sessionId = spec.id;
    this.streams.set(sessionId, handlers);
    return {
      session: {
        id: sessionId,
        kind: spec.kind,
        threadId: spec.threadId,
        pid: this.nextPid++,
        cwd: spec.cwd,
        command: spec.command,
        cols: spec.cols ?? 120,
        rows: spec.rows ?? 40,
        createdAt: 0,
        lastSeq: this.attachResult.replay?.at(-1)?.seq ?? 0,
        alive: true,
      },
      created: true,
      replay: [],
      dropped: 0,
      ...this.attachResult,
      stop: () => {
        this.streams.delete(sessionId);
      },
    };
  }

  async write(sessionId: string, data: Uint8Array | string): Promise<void> {
    this.writes.push({ sessionId, data: Buffer.from(data) });
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    this.resizes.push({ sessionId, cols, rows });
  }

  async kill(sessionId: string): Promise<void> {
    this.kills.push(sessionId);
  }

  async ack(sessionId: string, seq: number): Promise<void> {
    this.acks.push({ sessionId, seq });
  }

  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  // ---- 测试用的触发器 ----

  hasStream(sessionId: string): boolean {
    return this.streams.has(sessionId);
  }

  frame(sessionId: string, seq: number, text: string): void {
    const frame: OutputFrame = { sessionId, seq, data: Buffer.from(text, 'utf8'), foreground: null, at: 0 };
    this.streams.get(sessionId)?.onFrame?.(frame);
  }

  exit(sessionId: string, exitCode: number, signal: number | null = null): void {
    const exit: HostExit = { sessionId, exitCode, signal, at: 0 };
    this.streams.get(sessionId)?.onExit?.(exit);
  }

  /** 模拟与宿主的连接断开。 */
  drop(reason: string): void {
    this.connected = false;
    for (const listener of this.closeListeners) listener(reason);
  }

  written(sessionId: string): string {
    return Buffer.concat(this.writes.filter((item) => item.sessionId === sessionId).map((item) => Buffer.from(item.data))).toString('utf8');
  }
}

interface Rig {
  host: FakeHost;
  events: ProviderEvent[];
  start(input?: Partial<StartSessionInput>): ReturnType<ReturnType<typeof createHostPtyAdapter>['startSession']>;
}

// 驱动在起会话之前会查程序在不在、能不能执行，所以这里要有一个真实存在的可执行文件。
let agentDir = '';
let agentPath = '';

before(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'th-adapter-'));
  agentPath = join(agentDir, 'fake-agent');
  writeFileSync(agentPath, '#!/bin/sh\n');
  chmodSync(agentPath, 0o755);
});

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

const THREAD = (): StartSessionInput => ({ threadId: 'thread-1', command: [agentPath], cwd: agentDir });

function rig(options: { env?: Record<string, string> } = {}): Rig {
  const host = new FakeHost();
  const events: ProviderEvent[] = [];
  const adapter = createHostPtyAdapter({ host, ...options });
  return {
    host,
    events,
    start: (input = {}) => adapter.startSession({ ...THREAD(), ...input }, (event) => events.push(event)),
  };
}

const types = (events: ProviderEvent[]): string[] => events.map((event) => event.type);

describe('宿主版 PTY 驱动', () => {
  it('订阅回复与实时输出、退出紧邻时先交付历史，再交付新帧和退出', async () => {
    const { host, events, start } = rig();
    host.attachResult = { replay: [{ sessionId: 'agent:thread-1', seq: 1, data: Buffer.from('a'), foreground: null, at: 0 }] };
    const session = start();
    host.frame('agent:thread-1', 2, 'b');
    host.exit('agent:thread-1', 3);
    await Promise.resolve();
    assert.deepEqual(types(events), ['started', 'output', 'output', 'exited']);
    assert.deepEqual(host.acks.map(a => a.seq), [1, 2]);
    assert.equal(session.alive, false);
  });

  it('恢复前会话消失时不启动替代命令，也不向宿主发送环境变量', async () => {
    const host = Object.assign(new FakeHost(), {
      async attach(id: string): Promise<Attached> {
        assert.equal(id, 'agent:thread-1');
        throw new Error('missing session');
      },
    });
    const events: ProviderEvent[] = [];
    const adapter = createHostPtyAdapter({ host, attachOnly: true });
    adapter.startSession({ ...THREAD(), command: ['/missing'] }, event => events.push(event));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(types(events), ['error', 'exited']);
    assert.equal(host.ensures.length, 0);
    assert.equal(host.writes.length, 0);
  });

  it('能力和原来的 PTY 驱动是同一份声明，默认登记名也是 pty（DP-3）', () => {
    const { host } = rig();
    const adapter = createHostPtyAdapter({ host });
    assert.equal(adapter.id, 'pty');
    assert.equal(adapter.capabilities, PTY_CAPABILITIES, '同一个对象，不会各说各话');
    assert.equal(adapter.capabilities.output, 'terminal');
    assert.equal(adapter.capabilities.detectsTurnEnds, false);
    assert.deepEqual(adapter.capabilities.permissionModes, []);
    assert.equal(createHostPtyAdapter({ host, id: 'pty-host' }).id, 'pty-host');
  });

  it('一个线程的智能体终端在宿主里有个固定的名字', () => {
    assert.equal(agentSessionId('abc'), 'agent:abc');
    assert.equal(agentSessionId('abc'), agentSessionId('abc'), '重启后算出来还是它');
  });

  it('接上之后发 started，输出帧转成 output 事件，记下之后才回执', async () => {
    const { host, events, start } = rig();
    const session = start({ env: { MARINA_THREAD: '1' }, cols: 100, rows: 30 });
    assert.equal(session.alive, true);
    await tick();
    assert.deepEqual(types(events), ['started']);
    assert.equal((events[0] as { pid: number }).pid > 0, true, 'started 带上宿主里那个进程的编号');
    host.frame('agent:thread-1', 1, 'hel');
    host.frame('agent:thread-1', 2, 'lo\n');
    assert.deepEqual(types(events), ['started', 'output', 'output']);
    assert.deepEqual(
      events.slice(1).map((event) => Buffer.from((event as { data: Uint8Array }).data).toString('utf8')),
      ['hel', 'lo\n'],
    );
    assert.deepEqual(host.acks, [
      { sessionId: 'agent:thread-1', seq: 1 },
      { sessionId: 'agent:thread-1', seq: 2 },
    ]);
  });

  it('传给宿主的是会话的完整信息：线程自带的环境变量盖在基础环境上', async () => {
    const { host, start } = rig({ env: { PATH: '/base', HOME: '/home/base' } });
    start({ env: { MARINA_THREAD: '1', HOME: '/home/thread' }, cwd: agentDir, cols: 132, rows: 43 });
    await tick();
    assert.deepEqual(host.ensures, [
      {
        id: 'agent:thread-1',
        kind: 'agent',
        threadId: 'thread-1',
        command: [agentPath],
        cwd: agentDir,
        env: { PATH: '/base', HOME: '/home/thread', MARINA_THREAD: '1' },
        cols: 132,
        rows: 43,
      },
    ]);
  });

  it('接上之前收到的输入先排队，接上之后按顺序补发，末尾补回车', async () => {
    const { host, start } = rig();
    const session = start();
    session.write('hello');
    session.write('second line\n');
    assert.equal(host.writes.length, 0, '还没接上，没有发出去');
    await tick();
    assert.equal(host.written('agent:thread-1'), 'hello\rsecond line\r');
  });

  it('respond：按选项答复会抛错；按文字答复等于键入', async () => {
    const { host, start } = rig();
    const session = start();
    assert.throws(() => session.respond('req-1', { optionId: 'yes' }), /不支持按选项答复/);
    session.respond('req-1', { text: 'answer' });
    await tick();
    assert.equal(host.written('agent:thread-1'), 'answer\r');
  });

  it('interrupt 发送 Ctrl-C，不补回车', async () => {
    const { host, start } = rig();
    const session = start();
    await tick();
    session.interrupt();
    assert.equal(host.written('agent:thread-1'), '\x03');
  });

  it('writeRaw 原样送达按键：不归一化换行、不补回车（契约 v1 的原始输入入口）', async () => {
    const { host, start } = rig();
    const session = start();
    await tick();
    assert.ok(session.writeRaw !== undefined, '这个驱动提供原始输入');
    session.writeRaw('ls\n');
    session.writeRaw('\x1b[A');
    assert.equal(host.written('agent:thread-1'), 'ls\n\x1b[A');
  });

  it('接上之前收到的改大小，接上之后生效', async () => {
    const { host, start } = rig();
    const session = start();
    session.resize(90, 30);
    await tick();
    assert.deepEqual(host.resizes, [{ sessionId: 'agent:thread-1', cols: 90, rows: 30 }]);
  });

  it('程序不存在时同步抛错，线程进入失败状态的路径不变', () => {
    const { start } = rig();
    assert.throws(() => start({ command: ['/nonexistent/marina-test-program'] }), /找不到可执行的程序“\/nonexistent\/marina-test-program”/);
  });

  it('工作目录不是目录时同步抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-adapter-'));
    try {
      const file = join(dir, 'a-file');
      writeFileSync(file, 'x');
      const { start } = rig();
      assert.throws(() => start({ cwd: file }), /工作目录不存在/);
      assert.throws(() => start({ cwd: join(dir, 'missing') }), /工作目录不存在/);
      // 可执行的程序和一个真实的目录则通过。
      const ok = start({ command: [process.execPath], cwd: dir });
      assert.equal(ok.alive, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('宿主还没连上时同步抛错', () => {
    const { host, start } = rig();
    host.connected = false;
    assert.throws(() => start(), /终端宿主还没有连上/);
  });

  it('接不上时把原因作为一条错误写进线程，再补一个退出，好让运行器把它摘掉', async () => {
    const { host, events, start } = rig();
    host.failNext = new Error('没有名为“/x”的程序');
    const session = start();
    await tick();
    assert.equal(session.alive, false);
    assert.deepEqual(types(events), ['error', 'exited']);
    assert.match((events[0] as { message: string }).message, /终端宿主没能启动会话：没有名为“\/x”的程序/);
    assert.deepEqual(events[1], { type: 'exited', exitCode: 1, signal: null });
  });

  it('宿主报退出时转成 exited 事件，带上退出码和信号', async () => {
    const { host, events, start } = rig();
    const session = start();
    await tick();
    host.exit('agent:thread-1', 7, 9);
    assert.deepEqual(types(events), ['started', 'exited']);
    assert.deepEqual(events[1], { type: 'exited', exitCode: 7, signal: 9 });
    assert.equal(session.alive, false);
  });

  it('与宿主的连接断开：只报“状态未知”，不冒充一次退出（DP-10）', async () => {
    const { host, events, start } = rig();
    const session = start();
    await tick();
    host.drop('与终端宿主的连接已断开');
    assert.equal(session.alive, false);
    assert.deepEqual(types(events), ['started', 'turn.ended']);
    const ended = events[1] as { reason: string; message?: string };
    assert.equal(ended.reason, 'error');
    assert.match(ended.message ?? '', /无法确认这个会话是否还在运行/);
    assert.throws(() => session.write('more'), /会话没有建立起来/);
  });

  it('连接断开时会话还没接上：按启动失败处理', async () => {
    const { host, events, start } = rig();
    start();
    host.drop('连接已断开');
    await tick();
    assert.deepEqual(types(events), ['error', 'exited']);
  });

  it('接上个主进程留下的终端（FR-TRM-07）：宿主还留着的画面从头补一遍，比缓冲还早的不算故障', async () => {
    const { host, events, start } = rig();
    host.attachResult = {
      created: false,
      replay: [{ sessionId: 'agent:thread-1', seq: 7, data: Buffer.from('原来画到这儿\n', 'utf8'), foreground: null, at: 0 }],
      dropped: 12,
    };
    start();
    await tick();
    assert.deepEqual(host.replays, ['buffered'], '本进程手里没有画面，要求从头补');
    assert.deepEqual(types(events), ['started', 'output'], '不因为“更早的输出不在了”把这一轮判成出错');
    assert.equal(Buffer.from((events[1] as { data: Uint8Array }).data).toString('utf8'), '原来画到这儿\n');
    assert.deepEqual(host.acks, [{ sessionId: 'agent:thread-1', seq: 7 }], '补来的也记下来');
  });

  it('同一个进程里断了再接：从已经发出去的那一帧之后接着补，补不回来的如实报数', async () => {
    const { host, events, start } = rig();
    start();
    await tick();
    host.frame('agent:thread-1', 1, 'first');
    host.frame('agent:thread-1', 2, 'second');
    host.drop('与终端宿主的连接已断开');
    host.connected = true;
    assert.deepEqual(types(events), ['started', 'output', 'output', 'turn.ended']);

    host.attachResult = {
      created: false,
      replay: [{ sessionId: 'agent:thread-1', seq: 5, data: Buffer.from('after', 'utf8'), foreground: null, at: 0 }],
      dropped: 2,
    };
    const before = events.length;
    start();
    await tick();
    assert.deepEqual(host.replays, ['buffered', 'acked'], '已经发过第 2 帧，这次从它之后接着补');
    const again = events.slice(before);
    assert.deepEqual(types(again), ['started', 'output', 'turn.ended']);
    assert.equal(Buffer.from((again[1] as { data: Uint8Array }).data).toString('utf8'), 'after');
    assert.match((again[2] as { message?: string }).message ?? '', /2 帧输出没能补回来/);
  });

  it('会话退出之后再起的是新进程：没有画面可接，仍然从头补', async () => {
    const { host, events, start } = rig();
    start();
    await tick();
    host.frame('agent:thread-1', 1, 'first');
    host.exit('agent:thread-1', 0, null);
    start();
    await tick();
    assert.deepEqual(host.replays, ['buffered', 'buffered']);
    assert.equal(events.filter((event) => event.type === 'started').length, 2);
  });

  it('接上之前就被要求结束：接上之后立刻让宿主结束这个会话', async () => {
    const { host, start } = rig();
    const session = start();
    session.kill();
    await tick();
    assert.deepEqual(host.kills, ['agent:thread-1']);
    assert.equal(host.hasStream('agent:thread-1'), true, '订阅留着，等真正的退出通知到来');
  });

  it('kill 之后宿主报来的退出照样转成 exited，运行器才能把会话摘掉', async () => {
    const { host, events, start } = rig();
    const session = start();
    await tick();
    session.kill();
    assert.equal(session.alive, true, '结束之前不提前宣布已结束');
    assert.deepEqual(host.kills, ['agent:thread-1']);
    host.exit('agent:thread-1', 0, null);
    assert.deepEqual(types(events), ['started', 'exited']);
    assert.equal(session.alive, false);
  });
});
