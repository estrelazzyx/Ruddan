import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ScanSummary } from './scan.ts';
import {
  FirstRunWizard,
  createFirstRun,
  createJsonFileStore,
  isFinished,
  nextStep,
  planFirstMessage,
  reduceFirstRun,
} from './wizard.ts';

function summary(outcome: ScanSummary['outcome'], usable: string[] = []): ScanSummary {
  return { agents: [], outcome, usable, guidance: [], genericTerminal: true };
}

function tempFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-onboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state', 'first-run.json');
  mkdirSync(join(dir, 'state'));
  return file;
}

test('FR-INS-03 三件事的顺序不能乱', () => {
  const state = createFirstRun(0);
  assert.equal(nextStep(state), 'disclose');
  assert.throws(() => reduceFirstRun(state, { type: 'scan.completed', now: 1, summary: summary('ready') }), /disclose/);
  assert.throws(
    () => reduceFirstRun(state, { type: 'firstMessage.sent', now: 1, threadId: 't', driver: 'terminal' }),
    /disclose/,
  );
  assert.throws(() => reduceFirstRun(null, { type: 'disclose.acknowledged', now: 1 }), /还没有开始/);
});

test('FR-INS-03 按顺序走完；同一个动作只生效一次；完成之后都是空操作', () => {
  let state = createFirstRun(0);
  state = reduceFirstRun(state, { type: 'disclose.acknowledged', now: 10 });
  assert.equal(reduceFirstRun(state, { type: 'disclose.acknowledged', now: 99 }), state);
  state = reduceFirstRun(state, { type: 'scan.completed', now: 20, summary: summary('ready', ['claude']) });
  state = reduceFirstRun(state, { type: 'project.cloned', now: 30, path: '/p' });
  state = reduceFirstRun(state, { type: 'firstMessage.sent', now: 40, threadId: 'th1', driver: 'claude' });
  assert.equal(isFinished(state), true);
  assert.equal(state.finishedAt, 40);
  assert.equal(nextStep(state), null);
  assert.equal(state.project.source, 'cloned');
  assert.deepEqual(state.firstMessage, { threadId: 'th1', driver: 'claude' });
  assert.equal(reduceFirstRun(state, { type: 'project.skipped', now: 50, reason: 'later' }), state);
});

test('FR-INS-03 start 与 reset', () => {
  const started = reduceFirstRun(null, { type: 'start', now: 5 });
  assert.equal(started.startedAt, 5);
  assert.equal(reduceFirstRun(started, { type: 'start', now: 6 }), started);
  const done = reduceFirstRun(started, { type: 'disclose.acknowledged', now: 7 });
  const reset = reduceFirstRun(done, { type: 'reset', now: 8 });
  assert.equal(reset.startedAt, 8);
  assert.equal(reset.steps.disclose.status, 'pending');
  assert.equal(reset.finishedAt, null);
});

test('FR-INS-03 扫描可以重来（比如登录之后），但后两步推进之后就不行了', () => {
  let state = createFirstRun(0);
  state = reduceFirstRun(state, { type: 'disclose.acknowledged', now: 1 });
  state = reduceFirstRun(state, { type: 'scan.completed', now: 2, summary: summary('needsLogin') });
  state = reduceFirstRun(state, { type: 'scan.completed', now: 3, summary: summary('ready', ['codex']) });
  assert.equal(state.scan?.outcome, 'ready');
  assert.equal(state.steps.scan.at, 3);
  state = reduceFirstRun(state, { type: 'project.opened', now: 4, path: '/p' });
  assert.equal(reduceFirstRun(state, { type: 'scan.completed', now: 5, summary: summary('noAgents') }), state);
});

test('FR-INS-03 第一条消息只能用现在能用的智能体，或者通用终端', () => {
  let state = createFirstRun(0);
  state = reduceFirstRun(state, { type: 'disclose.acknowledged', now: 1 });
  state = reduceFirstRun(state, { type: 'scan.completed', now: 2, summary: summary('noAgents') });
  state = reduceFirstRun(state, { type: 'project.skipped', now: 3, reason: '先不关联项目' });
  assert.equal(state.steps.project.status, 'skipped');
  assert.equal(state.steps.project.reason, '先不关联项目');
  assert.throws(
    () => reduceFirstRun(state, { type: 'firstMessage.sent', now: 4, threadId: 't', driver: 'claude' }),
    /用不了/,
  );
  state = reduceFirstRun(state, { type: 'firstMessage.sent', now: 4, threadId: 't', driver: 'terminal' });
  assert.equal(state.firstMessage.driver, 'terminal');
});

test('FR-INS-03 跳过必须写明原因', () => {
  let state = createFirstRun(0);
  state = reduceFirstRun(state, { type: 'disclose.acknowledged', now: 1 });
  state = reduceFirstRun(state, { type: 'scan.completed', now: 2, summary: summary('ready', ['claude']) });
  assert.throws(() => reduceFirstRun(state, { type: 'project.skipped', now: 3, reason: '   ' }), /原因/);
  // 告知与扫描不能跳过。
  assert.equal(createFirstRun(0).steps.disclose.status, 'pending');
});

test('FR-INS-03 DP-9 第一条消息的计划：默认用第一个可用的智能体，没有就用通用终端；模式固定为监督', () => {
  const ready: ReturnType<typeof createFirstRun> = {
    ...createFirstRun(0),
    scan: summary('ready', ['codex', 'claude']),
  };
  assert.deepEqual(planFirstMessage(ready, { text: '  帮我看看  ' }), {
    projectPath: null,
    driver: 'codex',
    text: '帮我看看',
    mode: 'supervised',
  });
  const none = { ...createFirstRun(0), scan: summary('noAgents') };
  assert.equal(planFirstMessage(none, { text: 'hi' }).driver, 'terminal');
  assert.throws(() => planFirstMessage(ready, { text: '  ' }), /不能为空/);
  assert.throws(() => planFirstMessage(ready, { text: 'hi', driver: 'gemini' }), /用不了/);
});

test('FR-INS-03 断点续跑：重启之后从上一次停下的地方继续', async (t) => {
  const file = tempFile(t);
  const first = new FirstRunWizard({ store: createJsonFileStore(file), now: () => 100 });
  assert.equal(nextStep(await first.current()), 'disclose');
  await first.dispatch({ type: 'disclose.acknowledged' });
  await first.dispatch({ type: 'scan.completed', summary: summary('ready', ['claude']) });

  // 重启：新的实例读同一个文件。
  const second = new FirstRunWizard({ store: createJsonFileStore(file), now: () => 200 });
  const state = await second.current();
  assert.equal(nextStep(state), 'project');
  assert.equal(state.steps.disclose.at, 100);
  assert.deepEqual(state.scan?.usable, ['claude']);
  await second.dispatch({ type: 'project.opened', path: '/tmp/proj' });
  assert.equal(nextStep(await second.current()), 'firstMessage');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).steps.disclose.at, 100);
});

test('FR-INS-03 状态文件损坏或版本不认识时从头开始，不把用户挡在向导外面', async (t) => {
  const file = tempFile(t);
  writeFileSync(file, '{not json');
  assert.equal(await createJsonFileStore(file).load(), null);
  writeFileSync(file, JSON.stringify({ version: 99 }));
  assert.equal(await createJsonFileStore(file).load(), null);
  assert.equal(await createJsonFileStore(join(file, '..', 'missing.json')).load(), null);
});
