/**
 * FR-PRV-08 · 可选的官方 Claude Code 联测。仅在本机临时 HOME 使用回环 Messages 服务。
 * node evals/providers/claude-local.mjs "$(command -v claude)" [支持五档的模型 ID]
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { createClaudeAdapter } from '@marina/provider-claude';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';

const binary = process.argv[2], model = process.argv[3] || 'claude-sonnet-5-6';
assert.ok(binary && isAbsolute(binary), '请传入本机 Claude Code 程序的绝对路径');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'ruddan-claude-local-')));
const cwd = join(root, 'project'), config = join(root, 'config');
for (const dir of [cwd, config]) mkdirSync(dir, {mode: 0o700});
const deny = 'http://127.0.0.1:1';
const env = {
  HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', USER: 'localtest', LANG: 'en_US.UTF-8',
  HTTP_PROXY: deny, HTTPS_PROXY: deny, ALL_PROXY: deny, NO_PROXY: '127.0.0.1,localhost',
  CLAUDE_CONFIG_DIR: config, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1', ANTHROPIC_AUTH_TOKEN: 'only-for-loopback',
};
const observed = [];
const service = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/messages') return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString());
  const prompts = JSON.stringify(request.messages).match(/RuddanEffort-\d+\b/g);
  if (!request.stream || !prompts?.length) return res.writeHead(400).end();
  const number = observed.length + 1;
  observed.push({ model: request.model, effort: request.output_config?.effort, prompts });
  res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-cache' });
  const send = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({type,...fields}) + '\n\n');
  send('message_start', {message: {id: 'msg_sample_' + number, type: 'message', role: 'assistant', model: request.model,
    content: [], stop_reason: null, stop_sequence: null, usage: {input_tokens: 32, output_tokens: 1}}});
  send('content_block_start', {index: 0, content_block: {type: 'text', text: ''}});
  send('content_block_delta', {index: 0, delta: {type: 'text_delta', text: '回环应答 ' + number}});
  send('content_block_stop', {index: 0});
  send('message_delta', {delta: {stop_reason: 'end_turn', stop_sequence: null}, usage: {output_tokens: 10}});
  send('message_stop', {});
  res.end();
});

let app;
const conn = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const call = (method, params) => dispatch(app.ctx, conn, method, params);
try {
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:' + service.address().port;
  const driver = createClaudeAdapter({envIsComplete:true});
  let launches = 0;
  const claude = { ...driver, startSession(input, emit) {
    launches++;
    return driver.startSession({ ...input, env }, emit);
  } };
  app = createApp({ dataDir: join(root,'host'), knownBinaries: [], idleReclaim: false, adapters: new Map([['claude', claude]]) });
  const { thread } = await call('thread.create', { cwd, driverId: 'claude', title: '本机强度验收', model,
    command: [binary, '--setting-sources', 'user', '--no-session-persistence', '--strict-mcp-config'] });
  const threadId = thread.id;
  const events = () => app.orchestrator.readEvents(threadId, 1, 500).map(row => row.payload);
  const prompts = [];
  let active;
  for (const [index, level] of [undefined, 'low', 'medium', 'high', 'xhigh', 'max', undefined, null, 'low'].entries()) {
    const text = 'RuddanEffort-' + index;
    const params = { threadId, text, clientMessageId: 'local-' + index, ...(level !== undefined && {effort: level}) };
    if (level !== undefined) active = level ?? undefined;
    prompts.push(text);
    const receipt = await call('thread.send', params);
    assert.deepEqual(await call('thread.send', params), receipt);
    const deadline = Date.now() + 15_000;
    while (events().filter(e => e.type === 'turn.end').length <= index && Date.now() < deadline) await wait(30);
    assert.equal(events().filter(e => e.type === 'turn.end')[index]?.reason, 'completed');
    assert.equal(launches, 1, '强度变化不得重启 Claude');
    assert.equal(observed.length, index + 1);
    assert.equal(observed[index].model, model);
    assert.equal(observed[index].effort, active ?? observed[0].effort);
    assert.deepEqual(observed[index].prompts, prompts, '保留完整原会话，未另加摘要');
    assert.equal(app.orchestrator.getThread(threadId).effort, active);
    assert.equal(events().filter(e => e.type === 'message.delivery' && e.state === 'sent').length, index + 1);
  }
  assert.equal(events().filter(e => e.type === 'thread.providerChanged').length, 0);
  console.log(JSON.stringify({ model, launches, turns: observed.length, received: observed.map(a => a.effort),
    fullContext: true, duplicateWrites: 0 }));
} finally {
  await app?.close();
  service.closeAllConnections();
  service.close();
  await rm(root, {recursive:true,force:true,maxRetries:5,retryDelay:100});
}
