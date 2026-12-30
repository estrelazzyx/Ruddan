import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAcpAdapter } from '@marina/provider-acp';
import { createClaudeAdapter } from '@marina/provider-claude';
import { createCodexAdapter } from '@marina/provider-codex';
import { createOpenCodeAdapter } from '../../../packages/provider-opencode/src/index.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { LazyShellPath } from '../src/discover.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { waitFor } from './helpers.ts';
import { directTime, directUsage, models, prepareDirect, prompt, turns } from './usage-fixtures/direct.ts';

const isolated = { envIsComplete: true };
const adapters = {
  codex: createCodexAdapter(isolated),
  claude: createClaudeAdapter(isolated),
  acp: createAcpAdapter(isolated),
  opencode: createOpenCodeAdapter(isolated),
};
type Driver = keyof typeof adapters;

function jsonLines(path: string) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

// 只使用内置 Node 运行合成对端。所有驱动都经过实际命令构造、进程通信、会话编排和数据库。
async function replay(t: TestContext, driver: Driver, extra = false) {
  const tmp = scratch('usage-parity');
  const cwd = join(tmp.dir, 'work');
  mkdirSync(cwd);
  const executable = join(tmp.dir, 'agent');
  writeFileSync(executable, '#!/bin/sh\nexec "$REPLAY_NODE" "$REPLAY_PEER" "$@"\n', { mode: 0o700 });
  t.mock.method(LazyShellPath.prototype, 'get', async () => null);
  const home = join(tmp.dir, 'test-home');
  let now: number | undefined;
  const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([[driver, adapters[driver]]]),
    usageServices: { home, now: () => now ?? Date.now() } });
  const { url } = await app.listen(0);
  const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
  t.after(async () => {
    client.dispose();
    try { await app.close(); } finally { tmp.cleanup(); }
  });
  const peer = driver === 'opencode' ? '../../../packages/provider-opencode/test/fixtures/fake-opencode.mjs' : './usage-fixtures/stdio.mjs';
  const model = driver === 'codex' || driver === 'claude' ? models[driver] : null;
  const { thread } = await client.call('thread.create', {
    driverId: driver, command: driver === 'codex' ? [executable, 'app-server']
      : driver === 'opencode' ? [executable, '--fake-ready-delay=75'] : [executable],
    cwd, ...(model ? { model } : {}),
    env: { HOME: cwd, REPLAY_NODE: process.execPath, REPLAY_PEER: fileURLToPath(new URL(peer, import.meta.url)),
      REPLAY_DRIVER: driver, REPLAY_EXTRA: extra ? '1' : '0' },
  });
  const threadId = thread.id;
  const events = () => app.orchestrator.readEvents(threadId, 1, 100).map(event => event.payload);
  for (let turn = 1; turn <= turns; turn++) {
    const request = { threadId, text: prompt, clientMessageId: randomUUID() };
    await client.call('thread.send', request);
    // 重试只返回原回执，不应再向提供方发送一次用户消息。
    await client.call('thread.send', request);
    await waitFor(() => {
      const log = events();
      return log.filter(p => p.type === 'turn.end').length >= turn || log.some(p => p.type === 'error');
    }, driver + ' 回放第 ' + turn + ' 轮', 12000);
    assert.equal(app.orchestrator.getThread(threadId)?.statusReason, 'turn:completed', JSON.stringify(events()));
  }
  if (driver === 'opencode') {
    const sent = jsonLines(join(cwd, '.fake-opencode-requests.jsonl')).filter(row => row.path.endsWith('/prompt'));
    assert.deepEqual(sent.map(row => row.body.text), Array(turns).fill(prompt));
  } else {
    const sent = jsonLines(join(cwd, 'received.jsonl'));
    assert.deepEqual(sent, Array.from({ length: turns }, () => ({ model, blocks: [{ type: 'text', text: prompt }] })));
  }
  const all = events();
  assert.equal(all.filter(event => event.type === 'user.message').length, turns);
  assert.equal(all.filter(event => event.type === 'turn.end').length, turns);
  const usage = all.filter(event => event.type === 'usage');
  assert.equal(usage.length, driver === 'codex' ? 2 * turns : turns, '独立步骤保留，重复快照只记一次');
  const totals = { inputTokens: 0, outputTokens: 0 };
  for (const entry of usage) {
    totals.inputTokens += entry.inputTokens;
    totals.outputTokens += entry.outputTokens;
  }
  const { byProvider } = await client.call('usage.summary', { source: 'marina' });
  assert.equal(byProvider.length, 1);
  const row = byProvider[0]!;
  assert.equal(row.provider, driver);
  assert.equal(row.label, driver);
  assert.equal(row.model, driver === 'opencode' ? 'fake-1' : model ?? 'unknown');
  assert.deepEqual({ inputTokens: row.inputTokens, outputTokens: row.outputTokens }, totals);
  if (driver === 'codex' || driver === 'claude') {
    // 在临时主目录里回放直接运行的 JSONL，走实际的授权、历史读取与聚合。
    prepareDirect(home, driver);
    now = directTime;
    await client.call('usage.configure', { change: { kind: 'history', provider: driver, allowed: true } });
    const history = await client.call('usage.summary', { source: 'history', days: 1 });
    assert.equal(history.truncated, false);
    assert.equal(history.byProvider.length, 1);
    const direct = history.byProvider[0]!;
    assert.equal(direct.provider, driver);
    assert.equal(direct.model, model);
    for (const [key, expected] of Object.entries(directUsage[driver])) {
      assert.equal(direct[key as keyof Counts], expected, driver + ' 直接运行的 ' + key);
    }
  }
  return { ...totals, cachedTokens: row.cachedTokens ?? 0, cacheWriteTokens: row.cacheWriteTokens ?? 0 };
}

type Counts = typeof directUsage.codex;
function checkParity(recorded: Counts, direct: Counts) {
  // 确定性的夹具无测量误差。分列校验可避免多报输出、少报输入时两者互相抵消。
  assert.ok(recorded.inputTokens <= direct.inputTokens, '输入令牌超过直接运行基准');
  assert.ok(recorded.outputTokens <= direct.outputTokens, '输出令牌超过直接运行基准');
  assert.deepEqual(recorded, direct, '不得通过漏报、丢失缓存分类或零值通过额度校验');
}

for (const driver of ['codex', 'claude'] as const) {
  it('FR-USE-09 ' + driver + ' 同提示、同模型的两轮驱动用量与合成 CLI 历史一致', async t => {
    const direct = directUsage[driver];
    checkParity(await replay(t, driver), direct);
  });
}

it('FR-USE-09 输入偏高不能用输出偏低来抵消，漏报缓存也不能通过', () => {
  const direct = directUsage.codex;
  assert.throws(() => checkParity({ ...direct, inputTokens: 161, outputTokens: 39 }, direct), /输入令牌超过/);
  assert.throws(() => checkParity({ ...direct, cachedTokens: 0 }, direct), /丢失缓存分类/);
});

it('FR-USE-09 模拟每轮额外消耗一个输出令牌，端到端对等检查必须拒绝', async t => {
  const measured = await replay(t, 'claude', true);
  assert.equal(measured.outputTokens, 20);
  assert.throws(() => checkParity(measured, directUsage.claude), /输出令牌超过直接运行基准/);
});

// 下列协议不支持通过线程选择模型，仅核对协议数值和事件累加，不声称完成了 CLI 同模型比较。
it('FR-USE-09 ACP 同时上报空闲状态和最终响应时每轮只计一次', async t => {
  const measured = await replay(t, 'acp');
  assert.deepEqual(measured, { inputTokens: 104, outputTokens: 16, cachedTokens: 0, cacheWriteTokens: 0 });
});

it('FR-USE-09 OpenCode 本地模拟服务经 HTTP 和事件流回放，每轮计算 120 输入、300 缓存读取与 45 输出', async t => {
  const measured = await replay(t, 'opencode');
  assert.deepEqual(measured, { inputTokens: 840, outputTokens: 90, cachedTokens: 600, cacheWriteTokens: 0 });
});
