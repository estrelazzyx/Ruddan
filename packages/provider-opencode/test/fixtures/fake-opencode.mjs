// 一个假的 OpenCode 2 服务，给测试当被驱动的程序。照官方接口描述实现驱动用到的那几个端点；
// 智能体做什么由发给它的消息决定（见 script()），不是真的模型。
//
//   node fake-opencode.mjs serve --hostname=127.0.0.1 --port=<端口> [--fake-ready-delay=<毫秒>] [--fake-generation=1]
//                                    [--fake-exit=<退出码>] [--fake-hang]
//
// 密码取自环境变量 OPENCODE_PASSWORD（真的 OpenCode 2 也一定要密码）。会话登记在工作目录下的
// .fake-opencode-sessions.json，服务重启之后还认得原来的会话——真的 OpenCode 把会话存在它自己的数据库里，这里拿文件代替。
// 收到的每个请求记一行到 .fake-opencode-requests.jsonl，测试靠它核对驱动实际发了什么。
import { createServer } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const option = (name) => {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 3);
};
const hostname = option('hostname') ?? '127.0.0.1';
const port = Number(option('port'));
const delay = Number(option('fake-ready-delay') ?? 0);
const firstGeneration = option('fake-generation') === '1';
const exitWith = option('fake-exit');
const hang = args.includes('--fake-hang');
if (args[0] !== 'serve' || !Number.isInteger(port)) {
  process.stderr.write('用法：node fake-opencode.mjs serve --hostname=… --port=…\n');
  process.exit(2);
}

const password = process.env.OPENCODE_PASSWORD ?? '';
const SESSIONS_FILE = join(process.cwd(), '.fake-opencode-sessions.json');
const REQUESTS_FILE = join(process.cwd(), '.fake-opencode-requests.jsonl');
// 第一代对不认识的路径回网页；第二代对 /global/health 回网页。两代各自认不出对方的那个“我是谁”。
const SPA_HTML = '<!doctype html>\n<html lang="en"><body><div id="root"></div></body></html>\n';

if (exitWith !== undefined) {
  // 演一遍崩溃：听完之后（或者还没听）就带着这个退出码退出。
  setTimeout(() => {
    process.stderr.write('fake opencode: crashing on request\n');
    process.exit(Number(exitWith));
  }, delay + 200);
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const sessions = new Map();
let loaded = false;
let nextSession = 1;
let nextEvent = 1;
let nextMessage = 1;
const streams = new Set();
const durableSeq = new Map();

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'));
    for (const item of saved.sessions ?? []) {
      sessions.set(item.id, { ...item, busy: false, pending: new Map(), queue: [], steers: [], cancelWaiters: [] });
      nextSession = Math.max(nextSession, Number(item.id.slice(4)) + 1);
    }
  } catch {
    // 没有登记过。
  }
}

function save() {
  writeFileSync(
    SESSIONS_FILE,
    JSON.stringify({ sessions: [...sessions.values()].map((item) => ({ id: item.id, directory: item.directory, permissions: item.permissions })) }),
  );
}

function infoOf(session) {
  return {
    id: session.id,
    parentID: null,
    projectID: 'prj_fake',
    agent: null,
    model: null,
    cost: 0,
    outcome: session.outcome ?? null,
    time: { created: 1, updated: 1, busy: 0, idle: 0, viewed: 0, archived: 0 },
    title: null,
    permissions: session.permissions ?? [],
    location: { directory: session.directory },
  };
}

// ---------------------------------------------------------------------------
// 事件流
// ---------------------------------------------------------------------------
function durable(sessionID, version = 1) {
  const seq = (durableSeq.get(sessionID) ?? 0) + 1;
  durableSeq.set(sessionID, seq);
  return { aggregateID: sessionID, seq, version };
}

function emit(type, data, session = null, version = 1) {
  const event = { id: `evt_${nextEvent++}`, created: Date.now(), type };
  if (session !== null) {
    event.durable = durable(session.id, version);
    event.location = { directory: session.directory, workspaceID: 'wrk_fake' };
  }
  event.data = data;
  const frame = `id: ${event.id}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
  for (const response of streams) response.write(frame);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 假的智能体：说什么话、调什么工具、要不要来问，看消息里要它做什么
// ---------------------------------------------------------------------------
function messageOf(session) {
  const id = `msg_${nextMessage++}`;
  return id;
}

/** 说一段话：一小步、开始、几个增量、结束、这一小步的用量。 */
async function say(session, text, chunkSize = 24) {
  const assistantMessageID = messageOf(session);
  emit(
    'session.step.started',
    { sessionID: session.id, assistantMessageID, agent: 'build', model: { providerID: 'fake', id: 'fake-1' }, started: Date.now() },
    session,
  );
  emit('session.text.started', { sessionID: session.id, assistantMessageID, ordinal: 0 }, session);
  for (let at = 0; at < text.length; at += chunkSize) {
    if (session.cancelled) return;
    emit('session.text.delta', { sessionID: session.id, assistantMessageID, ordinal: 0, delta: text.slice(at, at + chunkSize) });
    await sleep(10);
  }
  emit('session.text.ended', { sessionID: session.id, assistantMessageID, ordinal: 0, text }, session);
  emit(
    'session.step.ended',
    {
      sessionID: session.id,
      assistantMessageID,
      finish: 'stop',
      cost: 0.0012,
      tokens: { input: 120, output: 45, reasoning: 0, cache: { read: 300, write: 0 } },
    },
    session,
  );
}

/** 调一个工具：输入流水开始、结束，开始执行，拿到结果。 */
async function useTool(session, id, name, input, output) {
  const assistantMessageID = messageOf(session);
  emit('session.tool.input.started', { sessionID: session.id, assistantMessageID, id, name }, session);
  emit('session.tool.input.ended', { sessionID: session.id, assistantMessageID, id, text: JSON.stringify(input) }, session);
  emit('session.tool.called', { sessionID: session.id, assistantMessageID, id, input, executed: true }, session);
  await sleep(20);
  emit(
    'session.tool.success',
    { sessionID: session.id, assistantMessageID, id, content: [{ type: 'text', text: output }], metadata: { exit: 0 }, executed: true },
    session,
    2,
  );
}

/** 向人请求许可，等到答复。返回 { reply, message }；被打断时返回 null。 */
function ask(session, id, action, resources, save, source) {
  return new Promise((resolve) => {
    const event = { id, sessionID: session.id, action, resources, save, ...(source ? { source } : { message: null }) };
    session.pending.set(id, { ...event, resolve });
    emit('permission.asked', event);
    session.cancelWaiters.push(() => resolve(null));
  });
}

async function script(session, text) {
  const step = session.stepped ? 'second' : 'first';
  session.stepped = true;
  if (text === 'tool') {
    await say(session, 'Running the tests.');
    await useTool(session, `tool_${step}`, 'shell', { command: 'npm test' }, '1 test passed\nexit 0');
    await say(session, 'Tests passed.');
    return;
  }
  if (text === 'ask') {
    const answer = await ask(session, `per_${step}`, 'shell', ['npm test'], ['npm test']);
    if (answer === null) return;
    if (answer.reply === 'reject') {
      await say(session, `Skipped it. The user said: ${answer.message ?? ''}`.trim());
      return;
    }
    await useTool(session, `tool_${step}`, 'shell', { command: 'npm test' }, '1 test passed');
    await say(session, 'Ran the tests.');
    return;
  }
  if (text === 'edit') {
    const answer = await ask(session, `per_${step}`, 'edit', ['/work/src/app.ts'], []);
    if (answer === null) return;
    await say(session, answer.reply === 'reject' ? 'Left the file alone.' : 'Edited the file.');
    return;
  }
  if (text === 'long') {
    for (let index = 0; index < 80 && !session.cancelled; index += 1) {
      emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_long', ordinal: 0, delta: `tick ${index} ` });
      await sleep(40);
    }
    if (!session.cancelled) await say(session, 'All done.');
    return;
  }
  if (text === 'crash') {
    // 回合跑到一半服务自己崩溃。
    emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_crash', ordinal: 0, delta: 'about to die ' });
    await sleep(30);
    process.stderr.write('fake opencode: fatal: out of memory\n');
    process.exit(7);
  }
  if (text === 'fail') {
    emit(
      'session.execution.failed',
      {
        sessionID: session.id,
        error: { type: 'provider_error', message: 'The model provider returned HTTP 500', status: 500, response: { body: 'upstream exploded' } },
      },
      session,
    );
    session.failed = true;
    return;
  }
  if (text === 'limit') {
    emit(
      'session.retry.scheduled',
      {
        sessionID: session.id,
        assistantMessageID: messageOf(session),
        attempt: 1,
        at: Date.now() + 30_000,
        error: { type: 'rate_limit_error', message: 'Too many requests', retryAfterMs: 30_000 },
      },
      session,
    );
    await sleep(30);
    await say(session, 'Went through on the second try.');
    return;
  }
  if (text === 'child') {
    await say(session, 'Handing this to a reviewer.');
    const assistantMessageID = messageOf(session);
    const id = `tool_${step}`;
    const child = { id: `ses_child_${step}`, directory: session.directory, busy: true, pending: new Map() };
    sessions.set(child.id, child);
    emit('session.tool.input.started', { sessionID: session.id, assistantMessageID, id, name: 'subagent' }, session);
    emit(
      'session.tool.called',
      { sessionID: session.id, assistantMessageID, id, input: { agent: 'reviewer', description: 'review the change', prompt: 'Review it.' }, executed: true },
      session,
    );
    emit('session.tool.progress', { sessionID: session.id, assistantMessageID, id, metadata: { sessionID: child.id } });
    const answer = await ask(child, `per_child_${step}`, 'shell', ['git diff'], []);
    if (answer === null) return;
    emit(
      'session.tool.success',
      { sessionID: session.id, assistantMessageID, id, content: [{ type: 'text', text: 'review finished' }], executed: true },
      session,
      2,
    );
    await say(session, answer.reply === 'reject' ? 'Reviewer was not allowed to look.' : 'Reviewer finished.');
    return;
  }
  if (text === 'drop-end' || text === 'drop-unknown' || text === 'drop-new-ask' || text === 'drop-replied') {
    emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_drop', ordinal: 0, delta: 'before the drop ' });
    if (text === 'drop-replied') void ask(session, 'per_external', 'shell', ['pwd'], []);
    await sleep(35);
    for (const response of streams) response.destroy();
    streams.clear();
    if (text === 'drop-new-ask') {
      const answer = await ask(session, 'per_gap', 'shell', ['pwd'], []);
      if (answer) await say(session, 'Received ' + answer.reply);
    }
    if (text === 'drop-replied') {
      session.pending.delete('per_external');
      emit('permission.replied', { sessionID: session.id, requestID: 'per_external', reply: 'reject' });
      await new Promise(resolve => session.cancelWaiters.push(resolve));
    }
    return;
  }
  if (text === 'drop') {
    // 把所有事件流连接掐断，过一会儿接着说：驱动应该重连，并且仍然等到回合结束。
    emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_drop', ordinal: 0, delta: 'before the drop ' });
    await sleep(30);
    for (const response of streams) response.destroy();
    streams.clear();
    await sleep(400);
    emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_drop', ordinal: 0, delta: 'after the drop' });
    return;
  }
  if (text === 'drop-ask') {
    // 先来问，再把事件流掐断：驱动重连之后要把这条还挂着的请求补报上来。
    const pending = ask(session, `per_${step}`, 'shell', ['rm -rf build'], []);
    await sleep(50);
    for (const response of streams) response.destroy();
    streams.clear();
    const answer = await pending;
    if (answer === null) return;
    await say(session, answer.reply === 'reject' ? 'Did not delete.' : 'Deleted.');
    return;
  }
  if (text === 'slowtool') {
    await say(session, 'Starting something slow.');
    const assistantMessageID = messageOf(session);
    emit('session.tool.input.started', { sessionID: session.id, assistantMessageID, id: 'tool_slow', name: 'shell' }, session);
    emit('session.tool.called', { sessionID: session.id, assistantMessageID, id: 'tool_slow', input: { command: 'sleep 600' }, executed: true }, session);
    await new Promise((resolve) => session.cancelWaiters.push(resolve));
    return;
  }
  if (text === 'steer me') {
    emit('session.text.delta', { sessionID: session.id, assistantMessageID: 'msg_steer', ordinal: 0, delta: 'working ' });
    // 等插话进来。
    await new Promise((resolve) => {
      session.steerWaiter = resolve;
      setTimeout(resolve, 2000);
    });
    await say(session, `Saw the steer: ${session.steers.join(' | ')}`);
    return;
  }
  await say(session, `You said: ${text}`);
}

// 用真实 CLI 录制的事件顺序来回放。等 Web 端确实答复之后再继续，避免跳过审批链路。
async function replayApproval(session) {
  const file = new URL('./v2.6.7-approval.jsonl', import.meta.url);
  let answer;
  for (const line of readFileSync(file, 'utf8').trimEnd().split('\n')) {
    const { type, data } = JSON.parse(line);
    if (type === 'permission.asked') {
      answer = await ask(session, data.id, data.action, data.resources, data.save, data.source);
      if (answer === null) return;
    } else if (type === 'permission.replied') {
      // 答复端点已发出这个事件。不能拿不匹配的答复继续播放成功记录。
      if (answer?.reply !== data.reply) throw new Error('审批回放预期收到拒绝');
    } else {
      emit(type, { ...data, sessionID: session.id }, session);
    }
  }
}

async function turn(session, text) {
  session.cancelled = false;
  session.failed = false;
  session.busy = true;
  session.outcome = null;
  try {
    if (text === 'replay-approval') {
      await replayApproval(session);
      if (!session.cancelled) return;
    } else {
      emit('session.execution.started', { sessionID: session.id }, session);
      await script(session, text);
    }
  } finally {
    session.busy = false;
    session.outcome = text === 'drop-unknown' ? null : session.failed ? 'failed' : session.cancelled ? 'interrupted' : 'succeeded';
    for (const entry of session.pending.values()) {
      // 回合结束了还挂着的请求作废。
      if (entry.resolve !== undefined) entry.resolve(null);
    }
    session.pending.clear();
    for (const wake of session.cancelWaiters.splice(0)) wake();
  }
  if (session.failed) return;
  if (session.cancelled) {
    emit('session.execution.interrupted', { sessionID: session.id, reason: 'user' }, session);
  } else {
    emit('session.execution.succeeded', { sessionID: session.id }, session);
  }
  const next = session.queue.shift();
  if (next !== undefined) {
    emit('session.inbox.delivered', { sessionID: session.id, inboxID: messageOf(session) }, session);
    void turn(session, next);
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(status === 204 ? undefined : JSON.stringify(body));
}

function authorized(request) {
  if (password === '') return false;
  return request.headers.authorization === `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? {} : JSON.parse(text);
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error) => {
    json(response, 500, { _tag: 'UnknownError', message: String(error?.message ?? error) });
  });
});

async function handle(request, response) {
  const url = new URL(request.url ?? '/', 'http://fake');
  const path = url.pathname;
  const body = request.method === 'GET' ? null : await readBody(request);
  appendFileSync(
    REQUESTS_FILE,
    `${JSON.stringify({ method: request.method, path, query: url.search, body, authorized: authorized(request) })}\n`,
  );

  if (!authorized(request)) {
    json(response, 401, firstGeneration ? '' : { _tag: 'UnauthorizedError', message: 'Authentication required' });
    return;
  }
  load();
  const reply = (status, value) => json(response, status, value);
  const notFound = (sessionID) => reply(404, { _tag: 'SessionNotFoundError', sessionID, message: 'Session not found' });

  if (path === '/api/info') {
    if (firstGeneration) {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(SPA_HTML);
      return;
    }
    reply(200, { version: '2.0.18', pid: process.pid, hostname: null, urls: [`http://${hostname}:${port}`], paths: { tmp: '/tmp/opencode' }, capabilities: null });
    return;
  }
  if (path === '/global/health') {
    if (firstGeneration) {
      reply(200, { healthy: true, version: '1.18.32' });
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(SPA_HTML);
    return;
  }
  if (path === '/api/event' && request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    response.write(`event: server.connected\ndata: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', data: { stream: 'fake' } })}\n\n`);
    streams.add(response);
    const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), 200);
    response.on('close', () => {
      clearInterval(keepAlive);
      streams.delete(response);
    });
    return;
  }
  if (path === '/api/session' && request.method === 'POST') {
    const id = `ses_${nextSession++}`;
    const session = {
      id,
      directory: body.location?.directory ?? process.cwd(),
      permissions: body.permissions ?? [],
      busy: false,
      pending: new Map(),
      queue: [],
      steers: [],
      cancelWaiters: [],
    };
    sessions.set(id, session);
    save();
    reply(200, { data: infoOf(session) });
    return;
  }
  if (path === '/api/permission/request' && request.method === 'GET') {
    const directory = url.searchParams.get('location[directory]');
    const pending = [...sessions.values()]
      .filter((session) => directory === null || session.directory === directory)
      .flatMap((session) => [...session.pending.values()].map(({ resolve, ...ask }) => ask));
    reply(200, { location: { directory: directory ?? process.cwd() }, data: pending });
    return;
  }
  if (path === '/api/session/active' && request.method === 'GET') {
    const data = Object.fromEntries([...sessions.values()].filter(s => s.busy).map(s => [s.id, { type: 'running' }]));
    reply(200, { data });
    return;
  }
  const update = /^\/api\/session\/([^/]+)$/.exec(path);
  if (update && request.method === 'PATCH') {
    const session = sessions.get(decodeURIComponent(update[1]));
    if (!session) return notFound(decodeURIComponent(update[1]));
    session.permissions = body.permissions;
    save();
    reply(204);
    return;
  }
  const permission = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(path);
  if (permission !== null && request.method === 'POST') {
    const session = sessions.get(decodeURIComponent(permission[1]));
    const requestID = decodeURIComponent(permission[2]);
    const entry = session?.pending.get(requestID);
    if (session === undefined) return notFound(decodeURIComponent(permission[1]));
    if (entry === undefined) return reply(404, { _tag: 'PermissionNotFoundError', requestID, message: 'Permission request not found' });
    session.pending.delete(requestID);
    emit('permission.replied', { sessionID: session.id, requestID, reply: body.decision });
    entry.resolve({ reply: body.decision, message: body.message ?? null });
    reply(204);
    return;
  }
  const listed = /^\/api\/session\/([^/]+)\/permission$/.exec(path);
  if (listed !== null && request.method === 'GET') {
    const session = sessions.get(decodeURIComponent(listed[1]));
    if (session === undefined) return notFound(decodeURIComponent(listed[1]));
    reply(200, { data: [...session.pending.values()].map(({ resolve, ...ask }) => ask) });
    return;
  }
  const interrupt = /^\/api\/session\/([^/]+)\/interrupt$/.exec(path);
  if (interrupt !== null && request.method === 'POST') {
    const session = sessions.get(decodeURIComponent(interrupt[1]));
    if (session === undefined) return notFound(decodeURIComponent(interrupt[1]));
    if (!session.busy) {
      reply(200, { interrupted: false });
      return;
    }
    session.cancelled = true;
    reply(200, { interrupted: true });
    for (const wake of session.cancelWaiters.splice(0)) wake();
    session.releaseReceipt?.();
    return;
  }
  const prompt = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
  if (prompt !== null && request.method === 'POST') {
    const session = sessions.get(decodeURIComponent(prompt[1]));
    if (session === undefined) return notFound(decodeURIComponent(prompt[1]));
    const delivery = body.delivery ?? null;
    if (body.text === 'drop-ack') {
      response.destroy();
      return;
    }
    if (body.text === 'delay-ack') {
      const release = new Promise(resolve => { session.releaseReceipt = resolve; });
      const started = turn(session, 'long');
      await Promise.race([started, release]);
      delete session.releaseReceipt;
      await started;
      reply(200, { data: { id: messageOf(session), sessionID: session.id, type: 'user' } });
      return;
    }
    reply(200, { data: { id: messageOf(session), sessionID: session.id, time: { created: Date.now() }, type: 'user', delivery } });
    if (session.busy && delivery === 'steer') {
      session.steers.push(body.text);
      session.steerWaiter?.();
      return;
    }
    if (session.busy) {
      session.queue.push(body.text);
      return;
    }
    void turn(session, body.text);
    return;
  }
  const one = /^\/api\/session\/([^/]+)$/.exec(path);
  if (one !== null && request.method === 'GET') {
    const id = decodeURIComponent(one[1]);
    const session = sessions.get(id);
    if (session === undefined) return notFound(id);
    reply(200, { data: infoOf(session) });
    return;
  }
  reply(404, { _tag: 'NotFoundError', message: `No such route: ${request.method} ${path}` });
}

if (!hang) {
  setTimeout(
    () =>
      server.listen(port, hostname, () => {
        process.stdout.write(`fake opencode listening on http://${hostname}:${port}\n`);
      }),
    delay,
  );
}
process.on('SIGTERM', () => process.exit(0));
