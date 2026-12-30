/**
 * 可选的真实 Codex app-server 集成验收。需要宿主提供官方二进制文件。
 * node evals/providers/codex-local.mjs "$(command -v codex)" [本机支持推理强度的模型名]
 * 只使用临时 HOME、独立的文件式登录目录与脚本化的回环 Responses 端点。
 */
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createApp } from '../../apps/server/src/app.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';

const binary = process.argv[2];
const effortModel = process.argv[3];
assert.ok(binary && isAbsolute(binary), '请显式传入 Codex 可执行文件的绝对路径');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'marina-codex-local-')));
const cwd = join(root, 'project');
const proxy = 'http://127.0.0.1:1';
const offline = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, offline, { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', CODEX_HOME: join(root, '.codex') });
process.chdir(root);
mkdirSync(cwd);
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
git('init', '-q', '-b', 'main');
writeFileSync(join(cwd, 'file.txt'), '初始');
git('add', 'file.txt');
git('-c', 'user.name=Ruddan', '-c', 'user.email=local@example.org', 'commit', '-qm', 'start');
const head = git('rev-parse', 'HEAD');
const received = [];
const models = [];
const efforts = [];
const model = 'marina-local-text';
const server = createServer(async (req, res) => {
  if (req.url !== '/v1/responses' || req.method !== 'POST') { res.writeHead(404).end(); return; }
  const chunks = [];
  for await (const buffer of req) chunks.push(buffer);
  const data = JSON.parse(Buffer.concat(chunks).toString());
  models.push(data.model);
  efforts.push(data.reasoning?.effort);
  received.push(data.input?.filter(item => item.role === 'user').flatMap(item =>
    item.content?.filter(part => part.type === 'input_text').map(part => part.text)) ?? []);
  const n = received.length;
  // 本地替身仅在临时仓库内写入已知的测试文件，模拟真实回合中的文件变动。
  if (n <= 2) writeFileSync(join(cwd, 'file.txt'), n === 1 ? '第一版' : '第二版');
  if (n === 2) writeFileSync(join(cwd, 'second.txt'), '第二轮新增');
  const id = 'msg_local_' + n;
  const text = '回环应答 ' + n;
  const message = { id, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const response = { id: 'resp_local_' + n, object: 'response', model: data.model, created_at: Math.floor(Date.now() / 1000), status: 'in_progress', output: [] };
  const part = { type: 'output_text', text: '', annotations: [] };
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  let seq = 0;
  function send(type, fields) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: ++seq, ...fields }) + '\n\n');
  }
  send('response.created', { response });
  send('response.output_item.added', { output_index: 0, item: message });
  const at = { item_id: id, output_index: 0, content_index: 0 };
  send('response.content_part.added', { ...at, part });
  for (const delta of [text.slice(0, 2), text.slice(2)]) send('response.output_text.delta', { ...at, delta });
  part.text = text;
  send('response.output_text.done', { ...at, text });
  send('response.content_part.done', { ...at, part });
  const item = { ...message, status: 'completed', content: [part] };
  send('response.output_item.done', { output_index: 0, item });
  const usage = { input_tokens: 34, input_tokens_details: { cached_tokens: 4 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 39 };
  send('response.completed', { response: { ...response, status: 'completed', output: [item], usage } });
  res.end();
});

const conn = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const boot = () => createApp({ dataDir: join(root, 'host'), knownBinaries: [], idleReclaim: false });
let app;
const call = (method, params) => dispatch(app.ctx, conn, method, params);
const events = id => app.orchestrator.readEvents(id, 1, 500).map(row => row.payload);
async function turn(id, text, number, change, choice = {}) {
  const start = events(id).length;
  let expected = text;
  if (change) {
    const { target, plan } = change;
    const params = { threadId: id, text, target, expectedVersion: plan.version, clientMessageId: 'switch-' + number };
    const receipt = await call('thread.switchProvider', params);
    assert.deepEqual(await call('thread.switchProvider', params), receipt);
    if (plan.context) expected = plan.context + '\n\n---\n\n' + text;
  } else await call('thread.send', { threadId: id, text, ...choice });
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const history = events(id);
    const end = history.filter(e => e.type === 'turn.end')[number - 1];
    if (end?.reason === 'completed') {
      assert.deepEqual(history.slice(start).filter(e => e.type === 'message.delivery').map(e => e.state), ['sent']);
      assert.ok(history.filter(e => e.type === 'text.delta').map(e => e.text).join('').endsWith('回环应答 ' + received.length));
      assert.equal(received.at(-1)?.at(-1), expected);
      console.log('已完成', number, '协议事件', history.length, '用量记录', history.filter(e => e.type === 'usage').length);
      return;
    }
    if (end || history.slice(start).some(e => e.type === 'error' || (!change && e.type === 'session.exited'))) break;
    await delay(30);
  }
  console.error('本地请求数', received.length, '收到事件', events(id).map(e => e.type).join(' '));
  for (const e of events(id).filter(e => e.type === 'error')) console.error(e.message.replaceAll(root, '<tmp>').slice(0, 360));
  throw new Error('本地 Codex 未能完成回合');
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  app = boot();
  const { instance } = await call('provider.saveInstance', { config: {
    driverId: 'codex', program: binary, label: '回环测试', args: [], env: offline, dataDir: null, maxConcurrentTurns: 1,
  } });
  const home = join(instance.dataDir, '.codex');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, 'config.toml'), [
    'model = "' + model + '"',
    'model_provider = "local_test"',
    'cli_auth_credentials_store = "file"',
    'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false',
    '[model_providers.local_test]',
    'name = "Ruddan local test"',
    'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
  ].join('\n') + '\n', { mode: 0o600 });
  const result = await call('provider.probeInstance', { id: instance.id });
  console.log('Codex CLI', result.version);
  const { thread } = await call('thread.create', { cwd, providerInstanceId: instance.id });
  assert.deepEqual(app.orchestrator.store.getThreadSpec(thread.id).command, [binary, 'app-server']);
  await turn(thread.id, '本地样本 A', 1);
  const original = app.orchestrator.store.getThreadSpec(thread.id).resumeSessionId;
  assert.ok(original);
  await app.close();
  app = boot();
  await turn(thread.id, '本地样本 B', 2);
  assert.equal(app.orchestrator.store.getThreadSpec(thread.id).resumeSessionId, original);
  assert.equal(received.length, 2);
  assert.ok(received[1].includes('本地样本 A'));
  const totals = events(thread.id).filter(e => e.type === 'usage');
  assert.deepEqual(totals.map(e => [e.inputTokens, e.outputTokens, e.cachedTokens]), [[34, 5, 4], [34, 5, 4]]);
  const { byProvider } = await call('usage.summary', { source: 'marina' });
  assert.equal(byProvider[0].label, 'codex · 回环测试');
  assert.equal(byProvider[0].inputTokens, 68);
  assert.equal(byProvider[0].outputTokens, 10);
  console.log('本地 Codex 新建与重启续接通过');
  const current = () => app.orchestrator.store.getThreadSpec(thread.id).resumeSessionId;
  const list = async () => (await call('checkpoint.list', { threadId: thread.id })).checkpoints;
  const checkpoints = await list();
  assert.deepEqual(checkpoints.map(c => c.turnId), ['1', '2']);
  assert.ok(checkpoints[0].restoreVersion, checkpoints[0].restoreBlock);
  const restore = { threadId: thread.id, commandId: 'restore-first', checkpointId: checkpoints[0].id,
    expectedVersion: checkpoints[0].restoreVersion };
  await assert.rejects(call('checkpoint.revert', restore), { code: 'confirmation_required' });
  const confirm = { ...restore, allowShared: true };
  const applied = await call('checkpoint.revert', confirm);
  assert.equal(applied.accepted, true);
  assert.deepEqual(await call('checkpoint.revert', confirm), applied);
  assert.notEqual(current(), original);
  const forked = current();
  assert.equal(readFileSync(join(cwd, 'file.txt'), 'utf8'), '第一版');
  assert.equal(existsSync(join(cwd, 'second.txt')), false);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal((await list()).length, 3);
  assert.equal(received.length, 2);
  await app.close();
  app = boot();
  assert.equal(current(), forked);
  await turn(thread.id, '分支样本 C', 3);
  assert.ok(received[2].includes('本地样本 A'));
  assert.ok(!received[2].includes('本地样本 B'));
  const backup = (await list()).find(c => c.label === 'rollback-backup:1');
  assert.ok(backup?.restoreVersion);
  await call('checkpoint.revert', { ...confirm, checkpointId: backup.id, expectedVersion: backup.restoreVersion, commandId: 'restore-backup' });
  assert.equal(readFileSync(join(cwd, 'file.txt'), 'utf8'), '第二版');
  assert.equal(readFileSync(join(cwd, 'second.txt'), 'utf8'), '第二轮新增');
  await turn(thread.id, '备份样本 D', 4);
  assert.ok(received[3].includes('本地样本 A') && received[3].includes('本地样本 B'));
  assert.ok(!received[3].includes('分支样本 C'));
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(received.length, 4);
  assert.deepEqual(events(thread.id).filter(e => e.type === 'usage').map(e =>
    [e.inputTokens, e.outputTokens, e.cachedTokens]), Array(4).fill([34, 5, 4]));
  assert.equal(new Set(events(thread.id).filter(e => e.type === 'message.delivery').map(e => e.messageId)).size, 4);
  console.log('原生分叉、重启后排除后续回合、恢复备份、用户分支不变均通过');
  const before = current();
  const target = { driverId: 'codex', instanceId: instance.id, model: 'marina-local-2', history: 'auto', maxChars: 2048 };
  const plan = await call('thread.previewSwitch', { threadId: thread.id, target });
  assert.equal(plan.history, 'native');
  assert.equal(plan.context, null);
  await turn(thread.id, '续接样本 E', 5, { target, plan });
  assert.equal(current(), before);
  assert.equal(models[4], target.model);
  assert.deepEqual(received[4].filter(s => s.includes('样本')), ['本地样本 A', '本地样本 B', '备份样本 D', '续接样本 E']);
  const transfer = { ...target, model, history: 'transfer' };
  const excerpt = await call('thread.previewSwitch', { threadId: thread.id, target: transfer });
  assert.equal(excerpt.history, 'transfer');
  for (const key of ['本地样本 A', '本地样本 B', '备份样本 D', '续接样本 E']) assert.ok(excerpt.context.includes(key));
  assert.doesNotMatch(excerpt.context, /分支样本 C/);
  await turn(thread.id, '摘录样本 F', 6, { target: transfer, plan: excerpt });
  assert.notEqual(current(), before);
  assert.equal(models[5], model);
  assert.equal(received[5].filter(s => s.includes('样本')).length, 1);
  assert.equal(received.length, 6);
  assert.equal(events(thread.id).filter(e => e.type === 'usage').length, 6);
  assert.equal(new Set(events(thread.id).filter(e => e.type === 'message.delivery').map(e => e.messageId)).size, 6);
  assert.equal(git('rev-parse', 'HEAD'), head);
  console.log('原生会话切换模型、指定摘录转移、只发送当前分支与六条独立回执均通过');
  if (effortModel) {
    // FR-PRV-08。核对实际到达回环端点的模型参数，包含没有重复选择的下一条消息。
    await turn(thread.id, '选择推理强度', 7, null, { model: effortModel, effort: 'high' });
    await turn(thread.id, '沿用上一轮', 8);
    await app.close();
    app = boot();
    await turn(thread.id, '重启后沿用', 9);
    await turn(thread.id, '调整推理强度', 10, null, { model: effortModel, effort: 'medium' });
    assert.deepEqual(models.slice(6), Array(4).fill(effortModel));
    assert.deepEqual(efforts.slice(6), ['high', 'high', 'high', 'medium']);
    assert.equal(new Set(events(thread.id).filter(e => e.type === 'message.delivery').map(e => e.messageId)).size, 10);
    console.log('官方 CLI 已向本机端点传递', effortModel, '及推理强度', efforts.slice(6).join(' → '));
  }
} finally {
  await app?.close();
  server.close();
  server.closeAllConnections();
  process.chdir(tmpdir());
  rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
