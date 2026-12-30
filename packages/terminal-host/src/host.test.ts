import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ForegroundSampler } from './foreground.ts';
import { TerminalHost, type TerminalHostOptions } from './host.ts';
import { NodePtyBackend } from './pty-backend.ts';
import type { EnsureReplay, RawFrame } from './protocol.ts';
import { TEST_TOKEN, FakeForegroundProbe, FakePtyBackend, TestLink, frameText } from './testing/fakes.ts';

const USER_SPEC = { id: 'us_1', kind: 'user' as const, threadId: 'thread-1', command: ['/bin/sh'], cwd: '/tmp' };
const AGENT_SPEC = { ...USER_SPEC, kind: 'agent', id: 'agent:t1' };

function makeHost(overrides: Partial<TerminalHostOptions> = {}): {
  host: TerminalHost;
  backend: FakePtyBackend;
  probe: FakeForegroundProbe;
  clock: { now: number };
} {
  const backend = new FakePtyBackend();
  const probe = new FakeForegroundProbe();
  const clock = { now: 1_000_000 };
  const host = new TerminalHost({
    backend,
    sampler: new ForegroundSampler({ probe, minIntervalMs: 0, now: () => clock.now }),
    token: TEST_TOKEN,
    frameWindowMs: 0,
    now: () => clock.now,
    ...overrides,
  });
  return { host, backend, probe, clock };
}

async function opened(
  link: TestLink,
  spec: Record<string, unknown> = USER_SPEC,
  mode: 'open' | 'ensure' = 'open',
  streamId = 's1',
  replay: EnsureReplay = 'acked',
): Promise<RawFrame> {
  const reply = await link.request(
    mode === 'open' ? { t: 'open', streamId, spec } : { t: 'ensure', streamId, spec, replay },
  );
  if (reply.t !== 'attached') throw new Error(`没有接上：${JSON.stringify(reply)}`);
  return reply;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type SessionRow = { id: string; alive: boolean; lastSeq: number; exitCode?: number };

/** list 的应答里的会话清单。线上的字段类型都是 unknown，这里取出来用。 */
const sessionsOf = (reply: RawFrame): SessionRow[] => reply.sessions as SessionRow[];
const num = (frame: RawFrame, key: string): number => Number(frame[key]);

describe('终端宿主的握手（DP-14）', () => {
  it('令牌对不上的连接被拒绝，之后什么也做不了', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    const reply = await link.handshakeReply('wrong-token');
    assert.equal(reply.t, 'rejected');
    assert.equal(reply.reason, 'bad-proof');
    assert.equal(link.closed, true, '拒绝之后连接被关掉');
    assert.equal(link.link.handshaken, false);
    assert.deepEqual(reply.hostProtocol, { min: 1, max: 1 }, '对方至少知道宿主支持哪些版本');
  });

  it('协议版本没有交集时明确拒绝，并说明宿主支持的范围', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    const reply = await link.handshakeReply(TEST_TOKEN, { min: 2, max: 3 });
    assert.equal(reply.t, 'rejected');
    assert.equal(reply.reason, 'protocol-unsupported');
    assert.deepEqual(reply.hostProtocol, { min: 1, max: 1 });
    assert.equal(link.closed, true);
  });

  it('握手通过后拿到宿主身份、定下来的协议版本和现有会话', async () => {
    const { host } = makeHost({ version: '9.9.9' });
    const link = new TestLink(host);
    const reply = await link.handshake();
    assert.equal(reply.t, 'welcome');
    assert.equal(reply.protocol, 1);
    assert.equal(link.link.handshaken, true);
    assert.equal((reply.host as { version: string }).version, '9.9.9');
    assert.equal((reply.host as { pid: number }).pid, process.pid);
    assert.deepEqual(reply.sessions, []);
  });

  it('握手之前发来的请求不被处理', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    const reply = await link.request({ t: 'list' });
    assert.equal(reply.t, 'error');
    assert.equal(reply.code, 'not-handshaken');
    assert.equal(link.closed, true);
  });

  it('不认识的请求得到明确回绝，不认识的通知被忽略', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    const before = link.frames.length;
    link.notify({ t: 'teleport', sessionId: 'us_1' });
    await sleep(20);
    assert.equal(link.frames.length, before, '不认识的通知不会引来任何帧');
    const reply = await link.request({ t: 'teleport' });
    assert.equal(reply.t, 'error');
    assert.equal(reply.code, 'unknown-request');
    // 新主进程对接旧宿主：不认识的只是个别请求，别的照常可用。
    assert.equal((await link.request({ t: 'list' })).t, 'sessions');
  });

  it('解析不了的行得到 bad-frame，连接不受影响', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    link.raw('{这不是 JSON');
    const reply = await link.wait((frame) => frame.t === 'error');
    assert.equal(reply.code, 'bad-frame');
    assert.equal((await link.request({ t: 'list' })).t, 'sessions');
  });
});

describe('会话与输出帧', () => {
  it('新建会话：信息原样交给后端，宿主自己的环境不并进去（FR-PRV-03）', async () => {
    const { host, backend } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    const reply = await opened(link, { ...USER_SPEC, env: { MARINA_TEST_ONLY: '1' }, cols: 80, rows: 24 });
    assert.equal(reply.created, true);
    assert.equal((reply.session as { id: string }).id, 'us_1');
    assert.equal((reply.session as { pid: number }).pid, backend.latest().pid);
    assert.equal((reply.session as { alive: boolean }).alive, true);
    assert.deepEqual(backend.inputs[0], {
      command: ['/bin/sh'],
      cwd: '/tmp',
      env: { MARINA_TEST_ONLY: '1' },
      cols: 80,
      rows: 24,
    });
  });

  it('没给尺寸时用默认值', async () => {
    const { host, backend } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    assert.equal(backend.inputs[0]?.cols, 120);
    assert.equal(backend.inputs[0]?.rows, 40);
  });

  it('输出攒成帧送出去，序号从 1 开始连续递增', async () => {
    const { host, backend } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    backend.latest().emit('hel');
    backend.latest().emit('lo\n');
    const first = await link.wait((frame) => frame.t === 'frame');
    backend.latest().emit('second');
    const second = await link.wait((frame) => frame.t === 'frame' && frame.seq === 2);
    assert.equal(frameText(first), 'hello\n');
    assert.equal(first.seq, 1);
    assert.equal(first.sessionId, 'us_1');
    assert.equal(first.streamId, 's1');
    assert.equal(frameText(second), 'second');
    assert.equal(typeof first.at, 'number');
  });

  it('同一个会话可以有几个订阅，各自从自己的游标开始补发', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a);
    backend.latest().emit('one');
    await a.wait((frame) => frame.t === 'frame' && frame.seq === 1);
    backend.latest().emit('two');
    await a.wait((frame) => frame.t === 'frame' && frame.seq === 2);

    const b = new TestLink(host);
    await b.handshake();
    const attached = await b.request({ t: 'attach', streamId: 's9', sessionId: 'us_1', fromSeq: 1 });
    assert.equal(attached.t, 'attached');
    assert.equal(attached.created, false);
    assert.equal((attached.replay as RawFrame[]).length, 1, '只补第 2 帧');
    assert.equal(frameText((attached.replay as RawFrame[])[0] as RawFrame), 'two');

    backend.latest().emit('three');
    assert.equal(frameText(await a.wait((frame) => frame.t === 'frame' && frame.seq === 3)), 'three');
    const forB = await b.wait((frame) => frame.t === 'frame' && frame.seq === 3);
    assert.equal(forB.streamId, 's9');
  });

  it('停止订阅后不再收到这个会话的帧，会话本身照常运行', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a);
    a.notify({ t: 'detach', streamId: 's1' });
    backend.latest().emit('after-detach');
    await sleep(30);
    assert.equal(a.of('frame').length, 0, '停止订阅之后没有再收到帧');
    assert.equal(sessionsOf(await a.request({ t: 'list' })).length, 1, '会话还在');
  });

  it('输出帧带当时采到的前台进程组（FR-TRM-06）', async () => {
    const { host, backend, probe, clock } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    const pid = backend.latest().pid;
    assert.equal((await link.request({ t: 'foreground', sessionId: 'us_1' })).foreground, null, '查不到时如实说没有');
    backend.latest().emit('before');
    assert.equal((await link.wait((candidate) => candidate.t === 'frame')).foreground, null, '没有样本的帧不带');

    probe.pgrps.set(pid, pid);
    probe.names.set(pid, 'zsh');
    clock.now += 500;
    await link.request({ t: 'foreground', sessionId: 'us_1' });
    backend.latest().emit('x');
    const frame = await link.wait((candidate) => candidate.t === 'frame' && candidate.foreground !== null);
    const foreground = frame.foreground as { pgid: number; name: string; sampledAt: number };
    assert.equal(foreground.pgid, pid);
    assert.equal(foreground.name, 'zsh');
    assert.equal(foreground.sampledAt, clock.now, '样本上带着采样时刻');
  });

  it('写入、改大小、结束都作用在对应的进程上', async () => {
    const { host, backend } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    link.notify({ t: 'write', sessionId: 'us_1', dataBase64: Buffer.from('你好\r', 'utf8').toString('base64') });
    link.notify({ t: 'resize', sessionId: 'us_1', cols: 132, rows: 43 });
    link.notify({ t: 'kill', sessionId: 'us_1' });
    await sleep(10);
    assert.equal(backend.latest().written(), '你好\r', '多字节字符按字节原样送达');
    assert.deepEqual(backend.latest().sizes, [{ cols: 132, rows: 43 }]);
    assert.equal(backend.latest().killed, true);
  });

  it('发往不存在的会话的通知被忽略，不报错', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    link.notify({ t: 'write', sessionId: 'nope', dataBase64: 'eA==' });
    link.notify({ t: 'kill', sessionId: 'nope' });
    link.notify({ t: 'ack', sessionId: 'nope', seq: 3 });
    await sleep(20);
    assert.equal(link.of('error').length, 0);
  });

  it('订阅号不能重复', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    const reply = await link.request({ t: 'attach', streamId: 's1', sessionId: 'us_1' });
    assert.equal(reply.t, 'error');
    assert.equal(reply.code, 'stream-exists');
  });
});

describe('重连与补发（FR-TRM-07）', () => {
  it('主进程确认记下多少，重连时就从那之后补发，不重复也不遗漏', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a, { ...USER_SPEC, kind: 'agent', id: 'agent:t1' }, 'ensure');
    for (const [index, text] of ['one', 'two', 'three'].entries()) {
      backend.latest().emit(text);
      await a.wait((frame) => frame.t === 'frame' && frame.seq === index + 1);
    }
    assert.deepEqual(
      a.of('frame').map((frame) => frameText(frame)),
      ['one', 'two', 'three'],
    );
    a.notify({ t: 'ack', sessionId: 'agent:t1', seq: 2 });

    // 主进程不告而别。
    a.end();
    const b = new TestLink(host);
    const welcome = await b.handshake();
    const listed = (welcome.sessions as { id: string; alive: boolean; lastSeq: number }[]).find((item) => item.id === 'agent:t1');
    assert.equal(listed?.alive, true, '重连的主进程一眼看到这个会话还活着');
    assert.equal(listed?.lastSeq, 3);

    const again = await opened(b, { ...USER_SPEC, kind: 'agent', id: 'agent:t1' }, 'ensure');
    assert.equal(again.created, false, '接上的是原来那个会话，没有另起一个');
    assert.equal(backend.handles.length, 1, '整个过程只起过一个进程');
    assert.deepEqual(
      (again.replay as RawFrame[]).map((frame) => [frame.seq, frameText(frame)]),
      [[3, 'three']],
      '只补主进程还没记下的那一帧',
    );
    assert.equal(again.dropped, 0);
  });

  it('刚起来的主进程要求从头补：宿主还留着的输出全部给它，上个主进程确认过的也在内', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a, AGENT_SPEC, 'ensure');
    for (const [index, text] of ['one', 'two', 'three'].entries()) {
      backend.latest().emit(text);
      await a.wait((frame) => frame.t === 'frame' && frame.seq === index + 1);
    }
    a.notify({ t: 'ack', sessionId: 'agent:t1', seq: 3 });

    // 崩溃之后重启的主进程：内存里的画面没了，即使全部输出都确认过也要重看一遍。
    a.end();
    const b = new TestLink(host);
    await b.handshake();
    const fresh = await opened(b, AGENT_SPEC, 'ensure', 's2', 'buffered');
    assert.equal(fresh.created, false);
    assert.equal(backend.handles.length, 1, '没有另起进程');
    assert.deepEqual(
      (fresh.replay as RawFrame[]).map((frame) => [frame.seq, frameText(frame)]),
      [
        [1, 'one'],
        [2, 'two'],
        [3, 'three'],
      ],
    );
    assert.equal(fresh.dropped, 0);
  });

  it('从头补的时候，比宿主缓冲还早的输出如实报成丢掉的帧数', async () => {
    const { host, backend } = makeHost({ bufferChars: { agent: 150 } });
    const a = new TestLink(host);
    await a.handshake();
    await opened(a, AGENT_SPEC, 'ensure');
    for (let index = 1; index <= 4; index += 1) {
      backend.latest().emit(`${index}${'x'.repeat(40)}`);
      await a.wait((frame) => frame.t === 'frame' && frame.seq === index);
    }
    const b = new TestLink(host);
    await b.handshake();
    const fresh = await opened(b, AGENT_SPEC, 'ensure', 's2', 'buffered');
    const replay = fresh.replay as RawFrame[];
    assert.ok(replay.length < 4, '留不住全部');
    assert.equal(num(fresh, 'dropped'), Number(replay[0]?.seq ?? 1) - 1, '丢掉的帧数等于留着的头一帧之前那些');
  });

  it('想补的那一段已经被挤掉时，如实报出丢了几帧', async () => {
    const { host, backend } = makeHost({ bufferChars: { user: 120 } });
    const a = new TestLink(host);
    await a.handshake();
    await opened(a);
    for (let index = 1; index <= 6; index += 1) {
      backend.latest().emit(`${index}${'x'.repeat(40)}`);
      await a.wait((frame) => frame.t === 'frame' && frame.seq === index);
    }
    const b = new TestLink(host);
    await b.handshake();
    const attached = await b.request({ t: 'attach', streamId: 's2', sessionId: 'us_1', fromSeq: 0 });
    const replay = attached.replay as RawFrame[];
    assert.ok(replay.length < 6, '留不住全部');
    const dropped = num(attached, 'dropped');
    assert.equal(dropped, Number(replay[0]?.seq ?? 1) - 1, '丢掉的帧数等于补发起点之前的那些');
    assert.equal(replay[0]?.seq, dropped + 1);
  });

  it('主进程不在的时候进程退出了：重连时能看到退出结果（7.2 不得静默丢失）', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a, { ...USER_SPEC, kind: 'agent', id: 'agent:t2' }, 'ensure');
    a.end();
    backend.latest().emit('last words');
    backend.latest().end(7, null);

    const b = new TestLink(host);
    const welcome = await b.handshake();
    const gone = (welcome.sessions as { id: string; alive: boolean; exitCode?: number }[]).find((item) => item.id === 'agent:t2');
    assert.equal(gone?.alive, false);
    assert.equal(gone?.exitCode, 7);

    // 再 ensure：原来的已经没了，于是起一个新的，序号接着往下数。
    const fresh = await opened(b, { ...USER_SPEC, kind: 'agent', id: 'agent:t2' }, 'ensure');
    assert.equal(fresh.created, true);
    assert.equal(backend.handles.length, 2);
    assert.equal((fresh.session as { lastSeq: number }).lastSeq, 1, '游标接着原来的会话，不会指到两帧上');
    backend.latest().emit('new');
    await b.wait((frame) => frame.t === 'frame' && frame.seq === 2);
  });
});

describe('退出与对账', () => {
  it('进程退出：最后的输出不丢，exit 送给所有已握手的连接', async () => {
    const { host, backend } = makeHost();
    const a = new TestLink(host);
    await a.handshake();
    await opened(a);
    const b = new TestLink(host);
    await b.handshake();

    backend.latest().emit('bye');
    backend.latest().end(7, null);
    const frame = await a.wait((candidate) => candidate.t === 'frame' && frameText(candidate) === 'bye');
    assert.equal(frame.seq, 1, '退出前的最后一段输出冲干净了');
    const exit = await a.wait((candidate) => candidate.t === 'exit');
    assert.equal(exit.exitCode, 7);
    assert.equal(exit.signal, null);
    assert.equal(exit.sessionId, 'us_1');
    const forB = await b.wait((candidate) => candidate.t === 'exit');
    assert.equal(forB.exitCode, 7, '没有订阅这个会话的连接也收得到');

    const sessions = (await a.request({ t: 'list' })).sessions as { id: string; alive: boolean; exitCode?: number }[];
    assert.deepEqual(sessions.map((item) => [item.id, item.alive, item.exitCode]), [['us_1', false, 7]]);
  });

  it('被信号结束时带上信号编号', async () => {
    const { host, backend } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    backend.latest().end(1, 9);
    const exit = await link.wait((candidate) => candidate.t === 'exit');
    assert.equal(exit.signal, 9);
  });

  it('已经结束的会话保留一段时间供对账，过期后清掉', async () => {
    const { host, backend, clock } = makeHost({ exitTtlMs: 1000 });
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    backend.latest().end(0, null);
    await link.wait((candidate) => candidate.t === 'exit');
    assert.equal(sessionsOf(await link.request({ t: 'list' })).length, 1);
    clock.now += 999;
    assert.equal(sessionsOf(await link.request({ t: 'list' })).length, 1);
    clock.now += 2;
    assert.equal(sessionsOf(await link.request({ t: 'list' })).length, 0);
  });

  it('结束的会话太多时只留最近的一部分', async () => {
    const { host, backend } = makeHost({ maxExitRecords: 2 });
    const link = new TestLink(host);
    await link.handshake();
    for (const id of ['us_a', 'us_b', 'us_c']) {
      await opened(link, { ...USER_SPEC, id }, 'open');
      backend.latest().end(0, null);
      await link.wait((candidate) => candidate.t === 'exit' && candidate.sessionId === id);
    }
    const sessions = (await link.request({ t: 'list' })).sessions as { id: string }[];
    assert.deepEqual(sessions.map((item) => item.id), ['us_b', 'us_c']);
  });
});

describe('出错的路', () => {
  it('还活着的同名会话不能被 open 顶掉', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    const reply = await link.request({ t: 'open', streamId: 's2', spec: USER_SPEC });
    assert.equal(reply.t, 'error');
    assert.equal(reply.code, 'session-exists');
  });

  it('ensure 不会接到别的线程或别的种类的同名会话上', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    await opened(link);
    const otherKind = await link.request({ t: 'ensure', streamId: 's2', spec: { ...USER_SPEC, kind: 'agent' }, replay: 'acked' });
    assert.equal(otherKind.code, 'session-exists');
    const otherThread = await link.request({ t: 'ensure', streamId: 's3', spec: { ...USER_SPEC, threadId: 'thread-2' }, replay: 'acked' });
    assert.equal(otherThread.code, 'session-exists');
  });

  it('接一个不存在的会话时回 not-found', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    const reply = await link.request({ t: 'attach', streamId: 's1', sessionId: 'ghost' });
    assert.equal(reply.code, 'not-found');
  });

  it('起不来时回 spawn-failed，原因原样带出', async () => {
    const { host, backend } = makeHost();
    backend.failure = new Error('spawn /nope ENOENT');
    const link = new TestLink(host);
    await link.handshake();
    const reply = await link.request({ t: 'open', streamId: 's1', spec: { ...USER_SPEC, command: ['/nope'] } });
    assert.equal(reply.t, 'error');
    assert.equal(reply.code, 'spawn-failed');
    assert.equal(reply.message, 'spawn /nope ENOENT');
    assert.equal(sessionsOf(await link.request({ t: 'list' })).length, 0, '失败的会话不留记录');
  });

  it('参数不对的请求回 bad-params', async () => {
    const { host } = makeHost();
    const link = new TestLink(host);
    await link.handshake();
    const cases: Record<string, unknown>[] = [
      { ...USER_SPEC, command: [] },
      { ...USER_SPEC, kind: 'robot' },
      { ...USER_SPEC, id: '../escape' },
      { ...USER_SPEC, cols: -1 },
    ];
    for (const spec of cases) {
      const reply = await link.request({ t: 'open', streamId: 's1', spec });
      assert.equal(reply.code, 'bad-params', JSON.stringify(spec));
    }
    assert.equal((await link.request({ t: 'resize', sessionId: 'us_1', cols: 0, rows: 10 })).t, 'error');
    const bad = await link.request({ t: 'open', streamId: 's1' });
    assert.equal(bad.code, 'bad-params', '缺少新建会话需要的信息');
  });

  it('FR-TRM-07 卸载仅能释放无人使用的空宿主，断开的活终端和其他窗口都保留', async () => {
    let shutdowns = 0;
    const { host, backend } = makeHost({ onShutdown: () => (shutdowns += 1) });
    const app = new TestLink(host);
    const installer = new TestLink(host);
    await app.handshake();
    await installer.handshake();
    const release = () => installer.request({ t: 'shutdown-if-idle' });
    assert.equal((await release()).released, false);
    await opened(app, USER_SPEC);
    app.end();
    assert.equal((await release()).released, false);
    assert.equal(backend.latest().killed, false);
    assert.equal(shutdowns, 0);
    backend.latest().end(0, null);
    assert.equal((await release()).released, true);
    assert.equal(shutdowns, 1);
    installer.end();
  });

  it('shutdown 结束所有会话，并通知宿主进程收尾', async () => {
    let shutdowns = 0;
    const { host, backend } = makeHost({ onShutdown: () => (shutdowns += 1) });
    const link = new TestLink(host);
    await link.handshake();
    await opened(link, USER_SPEC);
    await opened(link, { ...USER_SPEC, id: 'us_2' }, 'open', 's2');
    const reply = await link.request({ t: 'shutdown' });
    assert.equal(reply.t, 'ok');
    assert.equal(backend.handles.length, 2);
    assert.ok(backend.handles.every((handle) => handle.killed));
    assert.equal(shutdowns, 1);
  });
});

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

/** 起一个用真实 node-pty 的宿主，并建一个 /bin/sh 会话。 */
async function realShell(
  prefix: string,
  options: { minIntervalMs?: number } = {},
): Promise<{ link: TestLink; sessionId: string; shellPid: number; write(text: string): void; cwd: string }> {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  const host = new TerminalHost({
    backend: new NodePtyBackend(),
    sampler: new ForegroundSampler({ minIntervalMs: options.minIntervalMs }),
    token: TEST_TOKEN,
  });
  const link = new TestLink(host);
  await link.handshake();
  const reply = await link.request({
    t: 'open',
    streamId: 's1',
    spec: { id: `us_${prefix.replace(/[^a-z0-9]/g, '')}`, kind: 'user', threadId: 't', command: ['/bin/sh'], cwd, cols: 100, rows: 30 },
  });
  if (reply.t !== 'attached') throw new Error(JSON.stringify(reply));
  const sessionId = String((reply.session as { id: string }).id);
  return {
    link,
    sessionId,
    shellPid: (reply.session as { pid: number }).pid,
    write: (text) => link.notify({ t: 'write', sessionId, dataBase64: b64(text) }),
    cwd,
  };
}

describe('真实伪终端', () => {
  it('输入、输出、退出都经过真实的伪终端', { timeout: 20_000 }, async () => {
    const shell = await realShell('marina-th-real-');
    try {
      // 输入的算式由 shell 展开：回显的是原样输入，算出结果的是程序输出。
      shell.write('echo marker-$((6*7))\r');
      await shell.link.wait((frame) => frame.t === 'frame' && frameText(frame).includes('marker-42'), 8000);

      shell.link.notify({ t: 'resize', sessionId: shell.sessionId, cols: 120, rows: 40 });
      shell.write('stty size\r');
      await shell.link.wait((frame) => frame.t === 'frame' && /40\s+120/.test(frameText(frame)), 8000);

      shell.write('exit 5\r');
      const exit = await shell.link.wait((frame) => frame.t === 'exit', 8000);
      assert.equal(exit.exitCode, 5);
      assert.equal(exit.sessionId, shell.sessionId);
      assert.notEqual(shell.shellPid, process.pid);
    } finally {
      shell.link.notify({ t: 'kill', sessionId: shell.sessionId });
      rmSync(shell.cwd, { recursive: true, force: true });
    }
  });

  it('输出帧带真实的前台进程组：任务是前台时是任务的进程组，任务结束后回到 shell（FR-TRM-06）', { timeout: 30_000 }, async () => {
    const shell = await realShell('marina-th-fg-', { minIntervalMs: 20 });
    try {
      const { link, sessionId, shellPid } = shell;
      const sample = async (): Promise<{ pgid: number; name: string } | null> =>
        (await link.request({ t: 'foreground', sessionId })).foreground as { pgid: number; name: string } | null;

      // 一个会持续输出的前台任务。整段循环放在子进程里跑，所以自始至终只有一个进程组在前台。
      shell.write("sh -c 'for i in 1 2 3 4 5 6 7 8; do echo tick-$i; sleep 0.25; done'\r");
      const during = await link.wait(
        (frame) => frame.t === 'frame' && frame.foreground !== null && (frame.foreground as { pgid: number }).pgid !== shellPid,
        10_000,
      );
      const jobGroup = (during.foreground as { pgid: number }).pgid;
      assert.notEqual(jobGroup, shellPid, '任务在前台时，帧上的前台进程组不是 shell');
      const explicit = await sample();
      assert.equal(explicit?.pgid, jobGroup, '按需采样和帧上带的是同一个进程组');
      assert.equal(explicit?.name, 'sh');

      // 任务跑完，shell 回到前台。任务期间帧上带的一直是同一个进程组。
      await link.wait((frame) => frame.t === 'frame' && frameText(frame).includes('tick-8'), 10_000);
      const groups = new Set(
        link
          .of('frame')
          .map((frame) => (frame.foreground as { pgid: number } | null)?.pgid)
          .filter((pgid): pgid is number => typeof pgid === 'number' && pgid !== shellPid),
      );
      assert.deepEqual([...groups], [jobGroup]);
      let back: { pgid: number; name: string } | null = null;
      for (let attempt = 0; attempt < 40 && back?.pgid !== shellPid; attempt += 1) {
        await sleep(100);
        back = await sample();
      }
      assert.equal(back?.pgid, shellPid, '任务结束后 shell 回到前台');
      assert.equal(back?.name, 'sh', '程序名不带路径');
    } finally {
      shell.link.notify({ t: 'kill', sessionId: shell.sessionId });
      rmSync(shell.cwd, { recursive: true, force: true });
    }
  });

  it('智能体的会话和用户的会话是两个独立进程，输出各归各的（FR-TRM-03）', { timeout: 20_000 }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'marina-th-two-'));
    const host = new TerminalHost({
      backend: new NodePtyBackend(),
      sampler: new ForegroundSampler({ probe: new FakeForegroundProbe() }),
      token: TEST_TOKEN,
    });
    const link = new TestLink(host);
    try {
      await link.handshake();
      const agent = await link.request({
        t: 'ensure',
        streamId: 'a',
        spec: { id: 'agent:t3', kind: 'agent', threadId: 't3', command: [process.execPath, '-e', 'process.stdin.resume()'], cwd },
        replay: 'acked',
      });
      const user = await link.request({
        t: 'open',
        streamId: 'u',
        spec: { id: 'us_t3', kind: 'user', threadId: 't3', command: ['/bin/sh'], cwd },
      });
      assert.equal(agent.created, true);
      assert.equal(user.created, true);
      assert.notEqual((agent.session as { pid: number }).pid, (user.session as { pid: number }).pid);
      assert.equal((agent.session as { kind: string }).kind, 'agent');
      assert.equal((user.session as { kind: string }).kind, 'user');

      link.notify({ t: 'write', sessionId: 'us_t3', dataBase64: b64('echo user-only\r') });
      const frame = await link.wait((candidate) => candidate.t === 'frame' && frameText(candidate).includes('user-only'), 8000);
      assert.equal(frame.sessionId, 'us_t3', '用户终端的输出只算在用户终端头上');
      assert.equal(frame.streamId, 'u');
      assert.equal(link.of('frame').filter((candidate) => candidate.sessionId === 'agent:t3').length, 0);
    } finally {
      link.notify({ t: 'kill', sessionId: 'agent:t3' });
      link.notify({ t: 'kill', sessionId: 'us_t3' });
      await sleep(200);
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
