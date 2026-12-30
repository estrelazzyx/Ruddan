import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { readUsageHistory, type HistoryOptions } from './history.ts';

const START = Date.UTC(2026, 10, 13, 8);
const A = '01947239-1de8-7d18-8000-111111111111';
const B = '01947239-1de8-7d18-8000-222222222222';
const C = '01947239-1de8-7d18-8000-333333333333';
const D = '01947239-1de8-7d18-8000-444444444444';
const timestamp = (offset: number) => new Date(START + offset).toISOString();

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'marina-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'test-owner');
  mkdirSync(home);
  const codex = join(home, '.codex', 'sessions');
  const claude = join(home, '.claude', 'projects');
  const project = join(claude, '-Users-example-测试');
  const options: HistoryOptions = { home, provider: 'codex', since: START, until: START + 1000, signal: new AbortController().signal };
  return { dir, home, options, codex, claude, project,
    read: (p: Partial<HistoryOptions> = {}) => readUsageHistory({ ...options, ...p }),
    rollout: (id = A) => join(codex, '2026/09/01', 'rollout-2026-09-01T12-30-10-' + id + '.jsonl'),
    session: (id = A) => join(project, id + '.jsonl'),
  };
}

function save(path: string, ...items: unknown[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, items.map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\r\n'));
}

function tokens(input_tokens: number, output_tokens: number, cached_input_tokens = 0) {
  return { input_tokens, output_tokens, cached_input_tokens, reasoning_output_tokens: 1, total_tokens: input_tokens + output_tokens };
}

function codexEvent(offset: number, total_token_usage?: unknown, last_token_usage?: unknown) {
  return { timestamp: timestamp(offset), type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage, last_token_usage } } };
}

function claudeEvent(offset: number, id: string, output_tokens = 8) {
  return { timestamp: timestamp(offset), type: 'assistant', sessionId: A, requestId: 'req-' + id,
    message: { id, role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'PRIVATE-CONTENT' }],
      usage: { input_tokens: 2, output_tokens, cache_read_input_tokens: 10, cache_creation_input_tokens: 6 } } };
}

it('FR-USE-01 Codex 先做累计差再选时间范围，重复快照、限额与推理不会重复计数', async t => {
  const f = fixture(t);
  save(f.rollout(),
    { type: 'session_meta', payload: { id: A, cwd: 'PRIVATE-DIRECTORY' } },
    { type: 'turn_context', payload: { model: 'gpt-5.3-codex' } },
    codexEvent(-1, tokens(950, 22, 300)),
    codexEvent(0, tokens(990, 30, 331), tokens(40, 8, 31)),
    codexEvent(20, tokens(990, 30, 331), tokens(40, 8, 31)),
    { type: 'event_msg', payload: { type: 'token_count', info: null } },
    { type: 'turn_context', payload: { model: 'o3' } },
    codexEvent(1000, tokens(1022, 32, 331)),
    codexEvent(1001, tokens(2000, 400, 500)),
  );
  const result = await f.read();
  assert.deepEqual(result, { files: 1, missing: false, skipped: 0, truncated: false, records: [
    { model: 'gpt-5.3-codex', inputTokens: 40, outputTokens: 8, cachedTokens: 31, at: START, sessionId: A },
    { model: 'o3', inputTokens: 32, outputTokens: 2, at: START + 1000, sessionId: A },
  ] });
});

it('FR-USE-01 Codex 缺少上下文时保留 unknown，累计重置、最近一次与缓存写入分开处理', async t => {
  const f = fixture(t);
  save(f.rollout(),
    codexEvent(0, tokens(710, 20, 25), tokens(10, 2, 5)),
    codexEvent(1, tokens(5, 1, 3), tokens(5, 1, 3)),
    codexEvent(2, undefined, { ...tokens(9, 2, 7), cache_write_input_tokens: 2 }),
    codexEvent(2, undefined, { ...tokens(9, 2, 7), cache_write_input_tokens: 2 }),
  );
  const { records } = await f.read();
  assert.deepEqual(records.map(r => [r.model, r.inputTokens, r.outputTokens, r.cachedTokens, r.cacheWriteTokens]), [
    ['unknown', 10, 2, 5, undefined], ['unknown', 5, 1, 3, undefined], ['unknown', 9, 2, 7, 2],
  ]);
});

it('FR-USE-01/03 Claude 合并同一回复的分块与重复记录，历史不夹带用户输入、工具输出、会话路径和凭据', async t => {
  const f = fixture(t);
  const other = claudeEvent(4, 'second');
  other.message.model = 'PRIVATE-SECRET';
  other.sessionId = 'PRIVATE-SESSION';
  save(f.session(),
    claudeEvent(-1, 'old'),
    claudeEvent(0, 'first', 1),
    claudeEvent(1, 'first'),
    { ...claudeEvent(2, 'user'), type: 'user' },
    { type: 'result', timestamp: timestamp(3), usage: { input_tokens: 100, output_tokens: 99 } },
    other, claudeEvent(1001, 'future'),
  );
  save(f.session(B), claudeEvent(1, 'first'));
  save(f.rollout(), codexEvent(0, tokens(800, 99)));
  const result = await f.read({ provider: 'claude' });
  assert.deepEqual(result, { files: 2, missing: false, skipped: 0, truncated: false, records: [
    { model: 'claude-sonnet-4-6', inputTokens: 18, outputTokens: 8, cachedTokens: 10, cacheWriteTokens: 6, at: START + 1, sessionId: A },
    { model: 'unknown', inputTokens: 18, outputTokens: 8, cachedTokens: 10, cacheWriteTokens: 6, at: START + 4, sessionId: A },
  ] });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|Users|test-owner/);
});

it('FR-USE-03 只识别指定历史目录与文件名，忽略其他区域、子智能体和非历史文件', async t => {
  const f = fixture(t);
  const event = claudeEvent(1, 'm1');
  for (const path of [join(f.home, A + '.jsonl'), join(f.claude, A + '.jsonl'), join(f.project, '.hidden.jsonl'),
    join(f.project, 'debug.jsonl'), join(f.project, A + '.json'), join(f.project, A, 'subagents', B + '.jsonl')]) {
    save(path, event);
  }
  const name = 'rollout-2026-09-01T12-30-10-' + A + '.jsonl';
  for (const path of [join(f.codex, 'other', name), join(f.codex, '2026/12/32', name), join(f.codex, '2026/12/01', A + '.jsonl'),
    join(f.codex, '2026/12/01', 'rollout-private.jsonl'), join(f.home, '.codex', name)]) {
    save(path, codexEvent(0, tokens(2, 1)));
  }
  const empty = { records: [], missing: false, files: 0, truncated: false, skipped: 0 };
  assert.deepEqual(await f.read(), empty);
  assert.deepEqual(await f.read({ provider: 'claude' }), empty);
});

it('FR-USE-03 历史文件的软链、硬链、命名管道和中间目录链接均不能读取', async t => {
  const f = fixture(t);
  const outside = join(f.dir, 'synthetic-outside');
  const file = join(outside, D + '.jsonl');
  save(file, claudeEvent(0, 'not-permitted'));
  mkdirSync(f.project, { recursive: true });
  symlinkSync(file, f.session(A));
  linkSync(file, f.session(B));
  symlinkSync(outside, join(f.claude, '-linked-directory'), 'dir');
  if (process.platform !== 'win32') execFileSync('mkfifo', [f.session(C)]);
  const result = await f.read({ provider: 'claude' });
  assert.equal(result.files, 0);
  assert.deepEqual(result.records, []);
  assert.ok(result.skipped >= 3);
  save(join(outside, 'sessions', 'rollout-2026-09-01T12-30-10-' + B + '.jsonl'), codexEvent(0, tokens(3, 1)));
  symlinkSync(outside, join(f.home, '.codex'), 'dir');
  assert.deepEqual(await f.read(), { records: [], files: 0, skipped: 1, truncated: false, missing: false });
});

it('FR-USE-03 异常 JSON、负数、伪造时间或超长行不影响之后的有效用量', async t => {
  const f = fixture(t);
  save(f.rollout(), '{broken PRIVATE', codexEvent(2, tokens(-100, 2)), codexEvent(4, tokens(1, 1, 99)),
    { ...codexEvent(0, tokens(1, 1)), timestamp: 'not-time' },
    'X'.repeat(1024 * 1024 + 1), codexEvent(8, undefined, tokens(11, 2)));
  const result = await f.read();
  assert.equal(result.skipped, 5);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.records, [{ at: START + 8, model: 'unknown', inputTokens: 11, outputTokens: 2, sessionId: A }]);
});

it('FR-USE-02/03 没有历史时返回缺失标记，拒绝相对路径和越界参数，不泄露路径', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.read(), { records: [], missing: true, files: 0, truncated: false, skipped: 0 });
  for (const patch of [{ home: 'relative' }, { home: f.home + '/../other' }, { until: START - 1 },
    { provider: 'other' as HistoryOptions['provider'] }]) {
    await assert.rejects(f.read(patch), { name: 'TypeError', message: '用量历史参数无效' });
  }
});

it('FR-USE-02 授权预先或中途撤回直接终止，不返回部分数据和异常原文', async t => {
  const f = fixture(t);
  save(f.rollout(), codexEvent(0, tokens(3, 4)));
  const abort = new AbortController();
  const pending = f.read({ signal: abort.signal });
  abort.abort('PRIVATE');
  const expected = { name: 'AbortError', message: '已停止读取用量历史' };
  await assert.rejects(pending, expected);
  await assert.rejects(f.read({ signal: abort.signal }), expected);
});

it('FR-USE-01 累计值与单次快照交错、损坏和重放时保持同一基线', async t => {
  const f = fixture(t);
  save(f.rollout(), codexEvent(0, tokens(100, 10)),
    codexEvent(1, undefined, tokens(5, 1)), codexEvent(1, undefined, tokens(5, 1)),
    codexEvent(2, tokens(-1, 3)), codexEvent(3, tokens(108, 12)));
  const result = await f.read();
  assert.deepEqual(result.records.map(row => [row.inputTokens, row.outputTokens]), [[100, 10], [5, 1], [3, 1]]);
  assert.equal(result.skipped, 1);
});

it('FR-USE-02 已读到一条用量后撤销，后续行不会被解析且部分结果不会交给调用方', async t => {
  const f = fixture(t);
  const abort = new AbortController();
  save(f.rollout(), codexEvent(0, tokens(1, 1)), codexEvent(1, tokens(2, 2)));
  const parse = JSON.parse;
  let reads = 0;
  t.mock.method(JSON, 'parse', (raw: string) => {
    const event = parse(raw);
    if (event?.payload?.type === 'token_count') { reads++; abort.abort('PRIVATE'); }
    return event;
  });
  await assert.rejects(f.read({ signal: abort.signal }), { name: 'AbortError' });
  assert.equal(reads, 1);
});

it('FR-USE-03 读取有行数上限，达到上限明确标记结果不完整', async t => {
  const f = fixture(t);
  save(f.rollout(), codexEvent(0, tokens(3, 4)), '\n'.repeat(500000), codexEvent(20, tokens(9, 8)));
  const result = await f.read();
  assert.equal(result.truncated, true);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0]?.inputTokens, 3);
});

it('FR-USE-01 Claude 小时写入只计入一次，损坏的子集不能带入估算', async t => {
  const f = fixture(t);
  const entry = (id: string, hour: number) => {
    const item = claudeEvent(3, id);
    return { ...item, message: { ...item.message, usage: { ...item.message.usage,
      cache_creation: { ephemeral_1h_input_tokens: hour } } } };
  };
  save(f.session(), entry('first', 4), entry('second', 7));
  const data = await f.read({ provider: 'claude' });
  assert.equal(data.skipped, 1);
  assert.equal(data.records.length, 1);
  assert.equal(data.records[0]?.inputTokens, 18);
  assert.equal(data.records[0]?.cacheWriteTokens, 6);
  assert.equal(data.records[0]?.cacheWrite1hTokens, 4);
});
