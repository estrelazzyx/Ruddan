import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { TerminalStore } from './store.ts';
import { sample } from './testing/fake-host.ts';
import { rigTerminal, tick, waitFor } from './testing/rig.ts';

const decode = (dataBase64: string): string => Buffer.from(dataBase64, 'base64').toString('utf8');
const frameText = (data: Uint8Array): string => Buffer.from(data).toString('utf8');

describe('用户终端（FR-TRM-01）', () => {
  it('打开、输入、改大小、读滚屏、看前台、结束', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const record = await service.open({ threadId: 'thread-1', cwd: rig.dataDir, cols: 100, rows: 30 });
    assert.equal(record.kind, 'user');
    assert.match(record.id, /^us_[0-9a-f]{12}$/);
    assert.equal(record.endedAt, null);
    assert.equal(record.threadId, 'thread-1');
    assert.deepEqual(rig.host.opened, [
      {
        id: record.id,
        kind: 'user',
        threadId: 'thread-1',
        command: ['/bin/sh'],
        cwd: rig.dataDir,
        env: { PATH: '/usr/bin:/bin' },
        cols: 100,
        rows: 30,
      },
    ]);

    rig.host.frame(record.id, 1, 'hello\n', sample(77, 'zsh', rig.clock.now));
    rig.host.frame(record.id, 2, 'world\n');
    assert.equal(decode(service.snapshot(record.id).dataBase64), 'hello\nworld\n');
    assert.equal(service.snapshot(record.id).seq, 2);

    await service.write(record.id, 'ls\r');
    await service.write(record.id, Buffer.from('\x03', 'utf8'));
    assert.equal(rig.host.written(record.id), 'ls\r\x03', '原始输入原样送达');
    await service.resize(record.id, 90, 30);
    assert.deepEqual(rig.host.resizes, [{ id: record.id, cols: 90, rows: 30 }]);

    rig.host.samples.set(record.id, sample(record.pid ?? 0, 'sh', rig.clock.now));
    const foreground = await service.foreground(record.id);
    assert.deepEqual(foreground, { kind: 'shell', pgid: record.pid, name: 'sh', ageMs: 0 });

    rig.host.exit(record.id, 7, null);
    const ended = service.get(record.id);
    assert.equal(ended?.endedAt, rig.clock.now);
    assert.deepEqual([ended?.exitCode, ended?.exitSignal, ended?.endReason], [7, null, 'exited']);
    assert.equal(decode(service.snapshot(record.id).dataBase64), '', '进程结束，滚屏随之作废');
    await assert.rejects(service.write(record.id, 'more'), /已经结束，输入没有送达/);
  });

  it('打开时参数不对就不开，也不留记录', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    await assert.rejects(service.open({ threadId: '', cwd: rig.dataDir }), /threadId 不合法/);
    await assert.rejects(service.open({ threadId: 't', cwd: join(rig.dataDir, 'missing') }), /工作目录不存在/);
    assert.equal(rig.host.opened.length, 0);
    assert.deepEqual(service.listForThread('t').users, []);
  });

  it('宿主建不出会话时把原因带回来，不留半截记录', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    rig.host.failure = new Error('找不到可执行的程序“/nope”');
    await assert.rejects(service.open({ threadId: 't', cwd: rig.dataDir }), /找不到可执行的程序“\/nope”/);
    rig.host.failure = null;
    assert.deepEqual(service.listForThread('t').users, []);
  });

  it('一个线程可以开好几个用户终端', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const first = await service.open({ threadId: 't', cwd: rig.dataDir });
    const second = await service.open({ threadId: 't', cwd: rig.dataDir });
    assert.notEqual(first.id, second.id);
    assert.deepEqual(service.listForThread('t').users.map((item) => item.record.id), [first.id, second.id]);
  });
});

describe('智能体终端与用户终端分开（FR-TRM-03）', () => {
  it('智能体终端是驱动在宿主里建的，track 之后这里有它的记录；不能从这里输入', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const info = rig.host.put({ id: 'agent:thread-9', kind: 'agent', threadId: 'thread-9', command: ['/bin/agent'], cwd: '/work' });
    const record = await service.track({ ...info });
    assert.equal(record.kind, 'agent');
    assert.equal(record.pid, info.pid);
    assert.equal(record.cwd, '/work');

    await assert.rejects(service.write(info.id, 'x'), /这是智能体的终端/);
    await assert.rejects(service.resize(info.id, 80, 24), /这是智能体的终端/);
    await assert.rejects(service.closeTerminal(info.id), /这是智能体的终端/);
    assert.throws(() => service.snapshot(info.id), /这是智能体的终端/);
    assert.equal(rig.host.writes.length, 0);
    assert.deepEqual(rig.host.kills, []);

    // 它自己就是前台。
    const agentPid = info.pid;
    assert.ok(agentPid !== null);
    rig.host.samples.set(info.id, sample(agentPid, 'agent', rig.clock.now));
    assert.equal((await service.foreground(info.id)).kind, 'agent');
  });

  it('按线程列出来时，智能体的和用户的各在各的一栏', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    await service.track(rig.host.put({ id: 'agent:t1', kind: 'agent', threadId: 't1' }));
    const first = await service.open({ threadId: 't1', cwd: rig.dataDir });
    const second = await service.open({ threadId: 't1', cwd: rig.dataDir });
    const elsewhere = await service.open({ threadId: 't2', cwd: rig.dataDir });

    const t1 = service.listForThread('t1');
    assert.equal(t1.agent?.record.id, 'agent:t1');
    assert.equal(t1.agent?.foreground.kind, 'unknown', '还没有样本');
    assert.deepEqual(t1.users.map((item) => item.record.id), [first.id, second.id]);

    const t2 = service.listForThread('t2');
    assert.equal(t2.agent, null);
    assert.deepEqual(t2.users.map((item) => item.record.id), [elsewhere.id]);

    // 落在数据库里的也是分开的。
    const store = new TerminalStore(rig.openDb());
    assert.deepEqual(store.userTerminals('t1').map((item) => item.id), [first.id, second.id]);
    assert.equal(store.agentOf('t1')?.id, 'agent:t1');
  });
});

describe('终端帧与前台（FR-TRM-06）', () => {
  it('帧带着前台样本转给订阅者，用户终端和智能体终端都转', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const frames: { terminalId: string; threadId: string; kind: string; text: string; pgid: number | null }[] = [];
    const stop = service.onFrame((frame) =>
      frames.push({ terminalId: frame.terminalId, threadId: frame.threadId, kind: frame.kind, text: frameText(frame.data), pgid: frame.foreground?.pgid ?? null }),
    );
    const user = await service.open({ threadId: 't1', cwd: rig.dataDir });
    await service.track(rig.host.put({ id: 'agent:t2', kind: 'agent', threadId: 't2' }));

    rig.host.frame(user.id, 1, 'from user\n', sample(5, 'zsh', rig.clock.now));
    rig.host.frame('agent:t2', 1, 'from agent\n');
    assert.deepEqual(frames, [
      { terminalId: user.id, threadId: 't1', kind: 'user', text: 'from user\n', pgid: 5 },
      { terminalId: 'agent:t2', threadId: 't2', kind: 'agent', text: 'from agent\n', pgid: null },
    ]);

    // 列表里的前台判断用的是手头最新的样本，不向宿主重新采样。
    assert.equal(service.listForThread('t1').users[0]?.foreground.kind, 'other');
    stop();
    rig.host.frame(user.id, 2, 'after stop\n');
    assert.equal(frames.length, 2, '退订之后不再收到');
  });

  it('前台是谁：按名单判断，名单由调用方给；样本太旧、终端已结束都说不知道', async (t) => {
    const rig = rigTerminal(t, { agentPrograms: ['my-agent'] });
    const service = rig.boot();
    const user = await service.open({ threadId: 't', cwd: rig.dataDir });
    const pid = user.pid ?? 0;

    rig.host.samples.set(user.id, sample(pid, 'zsh', rig.clock.now));
    assert.equal((await service.foreground(user.id)).kind, 'shell');
    rig.host.samples.set(user.id, sample(pid + 1, 'my-agent', rig.clock.now));
    assert.equal((await service.foreground(user.id)).kind, 'agent');
    rig.host.samples.set(user.id, sample(pid + 2, 'make', rig.clock.now));
    assert.equal((await service.foreground(user.id)).kind, 'other');

    rig.clock.now += 60_000;
    assert.equal(service.listForThread('t').users[0]?.foreground.kind, 'unknown', '样本放了很久，不再算数');
    rig.host.samples.set(user.id, null);
    assert.deepEqual(await service.foreground(user.id), { kind: 'unknown', pgid: null, name: null, ageMs: null });

    rig.host.exit(user.id, 0, null);
    assert.equal((await service.foreground(user.id)).kind, 'unknown', '终端结束了');
  });
});

describe('和宿主对账（FR-TRM-07）', () => {
  it('重启之后：还活着的接上并补回滚屏，结束了的记下退出结果', async (t) => {
    const rig = rigTerminal(t);
    const first = rig.boot();
    const kept = await first.open({ threadId: 't1', cwd: rig.dataDir });
    const closed = await first.open({ threadId: 't2', cwd: rig.dataDir });
    first.close();

    // 主进程不在的这段时间里：一个终端还在跑并继续输出，一个结束了；
    // 另外有两个驱动建的智能体终端，一个结束了，一个还活着。
    rig.host.replay.set(kept.id, [
      { sessionId: kept.id, seq: 1, data: Buffer.from('while away\n'), foreground: sample(9, 'vim', rig.clock.now), at: 1 },
    ]);
    const keptInfo = rig.host.sessions.get(kept.id);
    assert.ok(keptInfo !== undefined);
    keptInfo.lastSeq = 1;
    rig.host.put({ id: 'agent:t3', kind: 'agent', threadId: 't3' });
    const liveAgent = rig.host.put({ id: 'agent:t4', kind: 'agent', threadId: 't4' });
    liveAgent.lastSeq = 6;
    rig.clock.now += 50;
    rig.host.exit(closed.id, 3, null);
    rig.host.exit('agent:t3', 1, 9);

    const second = rig.boot();
    const report = await second.sync();
    assert.deepEqual(report.live.map((item) => item.id), [kept.id, 'agent:t4']);
    assert.deepEqual(report.exited.map((item) => [item.id, item.exitCode, item.exitSignal]), [[closed.id, 3, null], ['agent:t3', 1, 9]]);
    assert.deepEqual(report.lost, []);

    assert.equal(decode(second.snapshot(kept.id).dataBase64), 'while away\n', '滚屏从宿主留着的输出里补回来了');
    assert.equal(second.listForThread('t1').users[0]?.foreground.name, 'vim');
    assert.deepEqual(rig.host.attachFrom, [0, 6], '用户终端从头补滚屏；智能体终端只要新出的帧');
    const closedRecord = second.get(closed.id);
    assert.deepEqual([closedRecord?.exitCode, closedRecord?.endReason], [3, 'exited']);
    assert.equal(new TerminalStore(rig.openDb()).agentOf('t3')?.exitSignal, 9, '记录落进了数据库');
  });

  it('宿主没留住的更早输出补不回来：滚屏标明画面不是从头开始的', async (t) => {
    const rig = rigTerminal(t);
    const first = rig.boot();
    const kept = await first.open({ threadId: 't1', cwd: rig.dataDir });
    first.close();
    // 这个终端跑了很久，最早的 8 帧已经被宿主挤掉了。
    rig.host.replay.set(kept.id, [{ sessionId: kept.id, seq: 9, data: Buffer.from('later\n'), foreground: null, at: 1 }]);
    const info = rig.host.sessions.get(kept.id);
    assert.ok(info !== undefined);
    info.lastSeq = 9;
    rig.host.dropped.set(kept.id, 8);

    const second = rig.boot();
    await second.sync();
    assert.equal(decode(second.snapshot(kept.id).dataBase64), 'later\n');
    assert.equal(second.snapshot(kept.id).seq, 9);
    assert.equal(second.snapshot(kept.id).truncated, true, '内容很短也要标：前面确实有过输出，只是不在了');
  });

  it('记录上写着还活着、宿主里却已经没有了：记成丢失，不编一个退出码', async (t) => {
    const rig = rigTerminal(t);
    const first = rig.boot();
    const gone = await first.open({ threadId: 't1', cwd: rig.dataDir });
    first.close();
    rig.host.forget(gone.id);

    const second = rig.boot();
    const report = await second.sync();
    assert.deepEqual(report.lost.map((item) => [item.id, item.endReason, item.exitCode, item.exitSignal]), [[gone.id, 'lost', null, null]]);
    assert.equal(second.get(gone.id)?.endedAt, rig.clock.now);
    assert.equal(second.listForThread('t1').users[0]?.record.endReason, 'lost');
  });

  it('对账是幂等的，再对一次不会把已经结束的改掉', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    rig.clock.now += 5;
    rig.host.exit(record.id, 2, null);
    const endedAt = rig.clock.now;
    rig.clock.now += 500;
    const report = await service.sync();
    assert.deepEqual(report.exited.map((item) => [item.id, item.exitCode]), [[record.id, 2]]);
    assert.equal(service.get(record.id)?.endedAt, endedAt, '第一次报来的结果为准');
    assert.deepEqual(report.lost, []);
  });
});

describe('结束', () => {
  it('closeTerminal 等到宿主报来退出才返回，调用方拿到的是最终记录', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    const endedRecords: unknown[] = [];
    service.onEnded((ended) => endedRecords.push(ended.id));

    const closing = service.closeTerminal(record.id);
    assert.deepEqual(rig.host.kills, [record.id]);
    rig.clock.now += 5;
    rig.host.exit(record.id, 0, null);
    const ended = await closing;
    assert.equal(ended.endedAt, rig.clock.now);
    assert.equal(ended.exitCode, 0);
    assert.deepEqual(endedRecords, [record.id]);
    assert.equal((await service.closeTerminal(record.id)).endedAt, ended.endedAt, '已经结束了就不用再关');
    assert.deepEqual(rig.host.kills, [record.id]);
  });

  it('不是这里记过的会话退出了：先把记录补上，再记结束', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const info = rig.host.put({ id: 'agent:t9', kind: 'agent', threadId: 't9', command: ['/bin/agent'] });
    rig.clock.now += 3;
    rig.host.exit('agent:t9', 5, null);
    const record = await waitFor(() => service.get('agent:t9'), '记录补上');
    assert.deepEqual([record.id, record.threadId, record.pid, record.exitCode, record.endReason, record.endedAt], ['agent:t9', 't9', info.pid, 5, 'exited', rig.clock.now]);
  });

  it('宿主里也查不到的会话退出了：什么都不做', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    rig.host.exit('ghost', 1, null);
    await tick(30);
    assert.equal(service.get('ghost'), null);
  });

  it('forget 只忘掉已经结束的；还活着的先关', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    assert.throws(() => service.forget(record.id), /还活着/);
    rig.host.exit(record.id, 0, null);
    service.forget(record.id);
    assert.equal(service.get(record.id), null);
    assert.deepEqual(service.listForThread('t1').users, []);
    service.forget(record.id);
  });

  it('服务关闭时只断开订阅，不结束任何终端', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot();
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    service.close();
    assert.deepEqual(rig.host.kills, []);
    assert.equal(service.get(record.id)?.endedAt, null, '终端还活着，只是这里不再看它了');
    service.close();
  });
});

describe('端口发现（FR-TRM-05）', () => {
  it('查这个终端领头进程的进程树；结果标上终端 id', async (t) => {
    const rig = rigTerminal(t);
    const asked: number[] = [];
    const service = rig.boot({
      listPorts: async (leaderPid) => {
        asked.push(leaderPid);
        return { ports: [{ port: 3000, host: '127.0.0.1', pid: leaderPid, processName: 'node', url: 'http://127.0.0.1:3000', allInterfaces: false }], unavailable: null };
      },
    });
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    const result = await service.ports(record.id);
    assert.deepEqual(asked, [record.pid]);
    assert.equal(result.sessionId, record.id);
    assert.deepEqual(result.ports.map((port) => port.port), [3000]);

    const agent = rig.host.put({ id: 'agent:t2', kind: 'agent', threadId: 't2' });
    await service.track(agent);
    await service.ports('agent:t2');
    assert.deepEqual(asked, [record.pid, agent.pid], '智能体终端里起的开发服务器也查得到');
  });

  it('查不了时把原因原样带出来；终端不存在或已结束时说明情况', async (t) => {
    const rig = rigTerminal(t);
    const service = rig.boot({ listPorts: async () => ({ ports: [], unavailable: '本机没有 lsof' }) });
    const record = await service.open({ threadId: 't1', cwd: rig.dataDir });
    assert.deepEqual(await service.ports(record.id), { sessionId: record.id, ports: [], unavailable: '本机没有 lsof' });
    assert.equal((await service.ports('no-such')).unavailable, '没有这个终端');
    rig.host.exit(record.id, 0, null);
    assert.match((await service.ports(record.id)).unavailable ?? '', /已经结束/);
  });
});

describe('默认的用户终端', () => {
  const saved = { SHELL: process.env.SHELL, LEAK: process.env.MARINA_TEST_LEAK };
  after(() => {
    if (saved.SHELL === undefined) delete process.env.SHELL;
    else process.env.SHELL = saved.SHELL;
    if (saved.LEAK === undefined) delete process.env.MARINA_TEST_LEAK;
    else process.env.MARINA_TEST_LEAK = saved.LEAK;
  });

  it('是登录 shell；环境变量只给一份干净的底子，不带上服务进程自己的', async (t) => {
    const rig = rigTerminal(t);
    process.env.MARINA_TEST_LEAK = 'do-not-leak';
    const openWith = async (shell: string | undefined) => {
      if (shell === undefined) delete process.env.SHELL;
      else process.env.SHELL = shell;
      await rig.boot({ shellCommand: undefined }).open({ threadId: 't', cwd: rig.dataDir });
      return rig.host.opened.at(-1);
    };

    const bash = await openWith('/opt/homebrew/bin/bash');
    assert.deepEqual(bash?.command, ['/opt/homebrew/bin/bash', '-l'], 'bash 用 -l 进入登录模式');
    assert.equal(bash?.env?.MARINA_TEST_LEAK, undefined, '服务进程里的变量不带给用户终端（FR-PRV-03）');
    assert.equal(bash?.env?.TERM, 'xterm-256color');
    assert.match(bash?.env?.PATH ?? '', /\/usr\/bin/);

    assert.deepEqual((await openWith('/bin/dash'))?.command, ['/bin/dash'], 'dash 不认 -l');
    assert.deepEqual((await openWith('relative/path'))?.command, ['/bin/sh'], '不是绝对路径就不认，退回 /bin/sh');
  });
});

it('FR-TRM-03 首帧早于 open/attach 返回时，先恢复滚屏再交付实时帧', async t => {
  const rig = rigTerminal(t);
  const first = rig.boot();
  const open = rig.host.open.bind(rig.host);
  rig.host.open = async (spec, handlers) => {
    const result = await open(spec, handlers);
    handlers?.onFrame?.({ sessionId: spec.id, at: 1, seq: 1, foreground: null, data: Buffer.from('hello') });
    return result;
  };
  const { id } = await first.open({ threadId: 't', cwd: rig.dataDir });
  assert.equal(decode(first.snapshot(id).dataBase64), 'hello');
  first.close();
  const attach = rig.host.attach.bind(rig.host);
  rig.host.attach = async (sessionId, from, handlers) => {
    const result = await attach(sessionId, from, handlers);
    handlers?.onFrame?.({ sessionId, at: 2, seq: 2, foreground: null, data: Buffer.from(' world') });
    return { ...result, replay: [{ sessionId, at: 1, seq: 1, foreground: null, data: Buffer.from('hello') }] };
  };
  const second = rig.boot();
  await second.sync();
  assert.equal(decode(second.snapshot(id).dataBase64), 'hello world');
});
