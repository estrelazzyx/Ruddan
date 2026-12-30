import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it, type TestContext } from 'node:test';
import { descendants, listSessionPorts, parseAddress, parseListeners, parseProcessTree, type RunCommand } from './ports.ts';

const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('解析 lsof 与 ps 的输出', () => {
  it('监听地址的几种写法', () => {
    assert.deepEqual(parseAddress('127.0.0.1:3000'), { host: '127.0.0.1', port: 3000 });
    assert.deepEqual(parseAddress('*:5432'), { host: '*', port: 5432 });
    assert.deepEqual(parseAddress('[::1]:8080'), { host: '::1', port: 8080 });
    // security-allow(public-bind): 测试在断言“能认出监听了所有网卡的地址”，不是在这里监听
    assert.deepEqual(parseAddress('[::]:4444'), { host: '::', port: 4444 });
    assert.deepEqual(parseAddress(' 192.168.1.5:80 '), { host: '192.168.1.5', port: 80 });
    assert.equal(parseAddress('3000'), null);
    assert.equal(parseAddress('a:b:c'), null);
    assert.equal(parseAddress('*:0'), null);
    assert.equal(parseAddress('*:65536'), null);
    assert.equal(parseAddress('[::1]:'), null);
    assert.equal(parseAddress('udp://*:53'), null);
  });

  it('lsof -Fpn：进程行之后跟着它的地址行；中间夹着的描述符行被跳过（macOS 实测会输出 f 字段）', () => {
    const output = ['p100', 'f12', 'n127.0.0.1:3000', 'f13', 'n*:7000', 'p200', 'f4', 'n[::1]:8080', 'nnot-an-address', 'n9999', 'p300'].join('\n');
    const listeners = parseListeners(output);
    assert.deepEqual(
      listeners.map((item) => [item.pid, item.host, item.port, item.url, item.allInterfaces]),
      [
        [100, '127.0.0.1', 3000, 'http://127.0.0.1:3000', false],
        [100, '*', 7000, 'http://localhost:7000', true],
        [200, '::1', 8080, 'http://[::1]:8080', false],
      ],
    );
    assert.deepEqual(parseListeners(''), []);
  });

  it('ps：程序名可以带空格，带路径的只留程序名，坏行被跳过', () => {
    const output = ['  1   0 /sbin/launchd', ' 500 499 zsh', '501 500 Google Chrome Helper (GPU)', '502 501 /usr/local/bin/node', 'abc def ghi', '   ', '503 501'].join('\n');
    const processes = parseProcessTree(output);
    assert.equal(processes.size, 4);
    assert.deepEqual(processes.get(501), { ppid: 500, name: 'Google Chrome Helper (GPU)' });
    assert.deepEqual(processes.get(502), { ppid: 501, name: 'node' });
    assert.deepEqual(processes.get(1), { ppid: 0, name: 'launchd' });
    assert.equal(parseProcessTree('').size, 0);
  });

  it('领头进程自己和它的全部后代，不管嵌套多深', () => {
    const processes = parseProcessTree(['10 1 shell', '11 10 node', '12 11 sleep', '13 11 node', '20 1 other', '21 20 node'].join('\n'));
    const family = descendants(processes, 10);
    assert.deepEqual([...family.keys()].sort(), [10, 11, 12, 13]);
    assert.equal(family.get(12), 'sleep');
    assert.equal(family.has(21), false, '别的进程树的进程不算');
    assert.deepEqual([...descendants(processes, 20).keys()].sort(), [20, 21]);
  });

  it('领头进程已经不在了：结果里只有它自己，名字记成 ?', () => {
    const family = descendants(parseProcessTree('10 1 shell\n11 10 node'), 99);
    assert.deepEqual([...family], [[99, '?']]);
  });
});

function fakeRun(outputs: Record<string, string | Error>): RunCommand {
  return async (file) => {
    const output = outputs[file];
    if (output === undefined) throw new Error(`没有给 ${file} 准备输出`);
    if (output instanceof Error) throw output;
    return output;
  };
}

const PS = ['10 1 /bin/zsh', '11 10 node', '12 10 node', '20 1 /usr/sbin/sshd'].join('\n');
const LSOF = ['p11', 'f12', 'n*:7000', 'p12', 'f3', 'n127.0.0.1:3000', 'p20', 'f4', 'n*:22'].join('\n');

describe('端口发现（FR-TRM-05）', () => {
  it('只列这个终端的进程树里在监听的端口，带上预览地址', async () => {
    const result = await listSessionPorts({ sessionId: 'us_1', leaderPid: 10 }, fakeRun({ ps: PS, lsof: LSOF }));
    assert.equal(result.unavailable, null);
    assert.deepEqual(
      result.ports.map((port) => [port.port, port.pid, port.processName, port.url, port.allInterfaces]),
      [
        [3000, 12, 'node', 'http://127.0.0.1:3000', false],
        [7000, 11, 'node', 'http://localhost:7000', true],
      ],
    );
  });

  it('不在那棵进程树里的端口不出现', async () => {
    const result = await listSessionPorts({ sessionId: 'us_1', leaderPid: 20 }, fakeRun({ ps: PS, lsof: LSOF }));
    assert.deepEqual(result.ports.map((port) => port.port), [22]);
  });

  it('什么都没在监听就是空清单，不是出错', async () => {
    const result = await listSessionPorts({ sessionId: 'us_1', leaderPid: 12 }, fakeRun({ ps: PS, lsof: '' }));
    assert.deepEqual(result, { sessionId: 'us_1', ports: [], unavailable: null });
  });

  it('工具不在或跑不起来：如实说查不到，不拿空清单冒充“没有端口”', async () => {
    const missing = await listSessionPorts({ sessionId: 'us_1', leaderPid: 10 }, fakeRun({ ps: PS, lsof: new Error('spawn lsof ENOENT') }));
    assert.equal(missing.ports.length, 0);
    assert.match(missing.unavailable ?? '', /查不到监听端口：.*ENOENT/);
    const slow = await listSessionPorts({ sessionId: 'us_1', leaderPid: 10 }, fakeRun({ ps: new Error('ps: Command timed out'), lsof: LSOF }));
    assert.match(slow.unavailable ?? '', /timed out/);
  });

  it('没有可查的领头进程时直接说明', async () => {
    const result = await listSessionPorts({ sessionId: 'us_1', leaderPid: 0 }, fakeRun({}));
    assert.deepEqual(result, { sessionId: 'us_1', ports: [], unavailable: '这个会话没有可查的领头进程' });
  });
});

describe('在本机上真的查一次', () => {
  it('子进程在监听的端口查得到，别的进程的不混进来', { timeout: 20_000 }, async (t: TestContext) => {
    // 本机没有系统级 Node，也没有任何智能体，所以用当前这个 Node 起一个只监听端口的小程序。
    const code = 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); setInterval(() => {}, 1000); });';
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    const leaderPid = child.pid;
    assert.ok(leaderPid !== undefined, '子进程起来了');
    t.after(() => child.kill());
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    const deadline = Date.now() + 8000;
    while (!stdout.includes('\n') && Date.now() < deadline) await tick();
    const port = Number(stdout.trim());
    assert.ok(Number.isInteger(port) && port > 0, `子进程应该报出它监听的端口，实际输出：${JSON.stringify(stdout)}`);

    const result = await listSessionPorts({ sessionId: 'us_real', leaderPid });
    assert.equal(result.unavailable, null);
    assert.deepEqual(
      result.ports.map((item) => [item.port, item.pid, item.processName, item.allInterfaces]),
      [[port, leaderPid, 'node', false]],
      '只有这个子进程的那一个端口',
    );

    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await exited;
    await tick(100);
    const after = await listSessionPorts({ sessionId: 'us_real', leaderPid });
    assert.deepEqual(after.ports, []);
  });
});
