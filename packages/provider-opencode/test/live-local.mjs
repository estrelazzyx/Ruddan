/**
 * 显式指定本机官方 OpenCode 2 程序。用临时 HOME、回环模型、真实服务和真实驱动核验协议。
 * 模型只会回答一条测试消息或请求 pwd。所有命令请求均拒绝，不使用真实项目和账号。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fetchTransport, startOpenCodeSession } from '../src/index.ts';

const executable = process.argv[2];
if (!executable || !isAbsolute(executable)) throw new Error('请明确指定 opencode 可执行文件的绝对路径');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'marina-opencode-local-')));
const cwd = join(root, 'work');
const home = join(root, 'home');
const tmp = join(root, 'tmp');
for (const dir of [cwd, home, tmp]) mkdirSync(dir);
const env = {
  PATH: [dirname(executable), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  HOME: home, TMPDIR: tmp, LANG: 'en_US.UTF-8', MARINA_LOCAL_MODEL: 'loopback',
  OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1',
};

const phrase = '本机测试模型已收到。';
let scenario;
let prompts = 0;
const peer = createServer((req, res) => {
  void model(req, res).catch(() => { res.destroy(); });
});

async function model(req, res) {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end('{}');
    return;
  }
  let body = '';
  for await (const piece of req) body += piece;
  const input = JSON.parse(body);
  const tools = input.tools?.map(t => t.function?.name) ?? [];
  const id = ++prompts;
  const ask = tools.includes('shell') && scenario.ask && input.messages?.at(-1)?.role === 'user';
  const text = tools.length ? phrase : '测试对话';
  const usage = { prompt_tokens: 123, completion_tokens: 9, total_tokens: 132 };
  const common = { id: 'chatcmpl-test' + id, model: 'local', created: Math.floor(Date.now() / 1000) };
  if (!input.stream) {
    const choices = [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }];
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...common, object: 'chat.completion', choices, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  function chunk(delta, finish_reason = null, extra = {}) {
    const value = { ...common, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...extra };
    res.write('data: ' + JSON.stringify(value) + '\n\n');
  }
  chunk({ role: 'assistant', content: '' });
  // 在停止测试中让请求保持进行中，防止回环模型先完成。OpenCode 中断后会主动断开请求。
  if (tools.length && scenario.interrupt) return;
  if (ask) {
    scenario.ask = false;
    const args = { command: 'pwd', description: 'Show the isolated temporary folder' };
    chunk({ tool_calls: [{ index: 0, id: 'call_mock', type: 'function', function: { name: 'shell', arguments: JSON.stringify(args) } }] });
    chunk({}, 'tool_calls', { usage });
  } else {
    if (tools.length && scenario.steer) {
      scenario.steer = false;
      await scenario.steering();
    }
    chunk({ content: text.slice(0, 3) });
    chunk({ content: text.slice(3) });
    chunk({}, 'stop', { usage });
  }
  res.end('data: [DONE]\n\n');
}

// 只截断一次真实订阅，不合成任何事件。重新订阅要靠驱动自己的恢复逻辑。
function transportFor(test) {
  return {
    async request(...args) {
      const path = new URL(args[1]).pathname;
      if (path.endsWith('/interrupt')) test.interrupted++;
      const res = await fetchTransport.request(...args);
      if (path === '/api/info' && res.status === 200) test.version = JSON.parse(res.body).version;
      if (path.endsWith('/prompt') && args[3]) test.deliveries.push(JSON.parse(args[3]).delivery ?? 'send');
      if (path === '/api/session/active') test.checked++;
      return res;
    },
    async stream(...args) {
      const chunks = await fetchTransport.stream(...args);
      if (!test.drop) return chunks;
      return (async function* truncateOnce() {
        let tail = '';
        const decoder = new TextDecoder();
        for await (const part of chunks) {
          tail += decoder.decode(part, { stream: true });
          const blocks = tail.split(/\r?\n\r?\n/);
          tail = blocks.pop();
          for (const block of blocks) {
            const data = block.split(/\r?\n/).find(line => line.startsWith('data:'));
            if (data && JSON.parse(data.slice(5)).type === test.drop) {
              test.dropped = true;
              test.drop = null;
              return;
            }
            yield Buffer.from(block + '\n\n');
          }
        }
      })();
    },
  };
}

async function run(name, input = {}) {
  const test = scenario = { deliveries: [], events: [], interrupted: 0, checked: 0, ...input };
  let finish;
  const stopped = new Promise(resolve => { finish = resolve; });
  const session = startOpenCodeSession({
    cwd, command: [executable], threadId: 'local-test', mode: 'supervised', env, resumeSessionId: test.resume,
  }, event => {
    test.events.push(event);
    if (event.type === 'permission.request') session.respond(event.requestId, { optionId: 'reject' });
    if (event.type === 'turn.ended') session.kill();
    if (event.type === 'exited') finish();
  }, { envIsComplete: true, transport: transportFor(test) });
  test.steering = async () => { test.steerReceipt = await session.writeWithReceipt('补充一条消息。'); };
  const deadline = setTimeout(() => session.kill(), 30000);
  try {
    const receipt = session.writeWithReceipt('请只回答一条简短的测试消息。');
    if (input.interrupt) session.interrupt();
    await stopped;
    const of = type => test.events.filter(e => e.type === type);
    console.log(name, test.version, test.events.map(e => e.type).join(' '), test.deliveries.join(' '));
    assert.match(test.version, /^2\./);
    assert.equal((await receipt).state, 'sent');
    assert.equal(of('exited').length, 1);
    assert.equal(of('session.ready').length, 1);
    assert.deepEqual(of('turn.ended').map(e => e.reason), [input.interrupt ? 'interrupted' : 'completed']);
    assert.equal(of('error').length, 0);
    if (input.resume) assert.equal(session.sessionId, input.resume);
    if (input.ask) {
      assert.equal(of('permission.request').length, 1);
      assert.equal(of('tool.result')[0]?.ok, false);
      if (!input.drop) assert.deepEqual(of('permission.request')[0]?.detail.command, ['pwd']);
    }
    if (input.drop) {
      assert.equal(test.dropped, true);
      assert.ok(test.checked > 0);
      assert.ok(of('notice').some(e => e.message.includes('不完整')));
    }
    if (input.interrupt) {
      assert.equal(test.interrupted, 1);
      assert.equal(of('text.delta').length, 0);
    }
    else assert.ok(of('text.delta').map(e => e.text).join('').includes(phrase));
    if (input.steer) {
      assert.equal(test.steerReceipt?.state, 'sent');
      assert.deepEqual(test.deliveries, ['send', 'steer']);
    }
    return session.sessionId;
  } finally {
    clearTimeout(deadline);
    session.kill();
    await stopped;
  }
}

try {
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  writeFileSync(join(cwd, 'opencode.jsonc'), JSON.stringify({
    model: 'marina-local/local',
    providers: { 'marina-local': {
      name: 'Ruddan virtual model', env: ['MARINA_LOCAL_MODEL'], package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:' + peer.address().port + '/v1' }, models: { local: { name: 'Local mock' } },
    } },
  }));
  const resume = await run('消息与审批', { ask: true });
  await run('重启后续接', { resume });
  await run('断线期间的新审批', { drop: 'permission.asked', ask: true });
  await run('断线期间完成任务', { drop: 'session.execution.succeeded' });
  await run('开始前停止', { interrupt: true });
  await run('执行中引导', { steer: true });
  console.log('六个场景全部通过');
} finally {
  peer.close();
  peer.closeAllConnections();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
