import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RaceError, assertCanPublish, chooseRaceWinner, compareRace, formatRaceSummary, planRace } from './race.ts';
import type { LaneOutcome, RaceInput, RacePlan } from './race.ts';

const HUMAN = { kind: 'human', deviceId: 'device-1' } as const;
const BOT = { kind: 'automation', name: 'orchestrator' } as const;
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

const input = (patch: Partial<RaceInput> = {}): RaceInput => ({
  raceId: 'login-fix',
  project: 'acme/app',
  environmentId: 'local',
  title: '修复登录跳转',
  prompt: '登录之后没有带上会话 cookie',
  base: { ref: 'main', sha: 'c0ffee1' },
  contestants: [
    { id: 'codex', driverId: 'codex', model: 'gpt-x' },
    { id: 'claude', driverId: 'claude-code', model: 'sonnet' },
  ],
  checks: [{ name: 'tests' }, { name: 'lint', required: false }],
  requestedBy: HUMAN,
  parentMode: 'supervised',
  ...patch,
});

const outcome = (laneId: string, patch: Partial<LaneOutcome> = {}): LaneOutcome => ({
  laneId,
  state: 'finished',
  headSha: HEAD_A,
  diff: { files: 10, additions: 100, deletions: 20, bytes: 4_000 },
  checks: { tests: 'passed', lint: 'passed' },
  ...patch,
});

function code(run: () => unknown): string {
  try {
    run();
    return 'ok';
  } catch (error) {
    return error instanceof RaceError ? error.code : `不是 RaceError：${String(error)}`;
  }
}

function reasons(verdict: ReturnType<typeof compareRace>, laneId: string): string {
  return verdict.lanes.find((lane) => lane.lane.id === laneId)?.reasons.map((reason) => reason.zh).join('；') ?? '';
}

test('FR-ORG-12 计划：任务、起点、模式对所有车道一字不差，每条车道各用一个工作树', () => {
  const plan = planRace(input());
  assert.equal(plan.lanes.length, 2);
  for (const lane of plan.lanes) {
    assert.equal(lane.prompt, plan.prompt);
    assert.equal(lane.raceId, 'login-fix');
    assert.deepEqual(lane.base, { ref: 'main', sha: 'c0ffee1' });
    assert.equal(lane.placement, 'newWorktree');
    assert.equal(lane.mode, 'supervised');
    assert.equal(lane.environmentId, 'local');
  }
  assert.deepEqual(
    plan.lanes.map((lane) => [lane.id, lane.driverId, lane.model]),
    [
      ['codex', 'codex', 'gpt-x'],
      ['claude', 'claude-code', 'sonnet'],
    ],
  );
  assert.match(plan.lanes[0]?.title ?? '', /^\[竞速 login-fix\] 修复登录跳转 · codex$/);
  assert.deepEqual(plan.checks, [
    { name: 'tests', required: true },
    { name: 'lint', required: false },
  ]);
  assert.deepEqual(plan.limits, { maxLanes: 4, maxDiffBytes: 524_288, maxPromptChars: 32_000 });
  assert.deepEqual(plan.requestedBy, HUMAN);
});

test('FR-ORG-12 车道的模式：默认监督；可以指定得更宽，但不比发起它的线程宽；所有车道一样', () => {
  // security-allow(mode-candidate): 测试里在核对模式的上限，不是在设默认模式。
  const narrower = planRace(input({ parentMode: 'autoAcceptEdits', mode: 'fullAccess' }));
  assert.ok(narrower.lanes.every((lane) => lane.mode === 'autoAcceptEdits'));
  // security-allow(mode-candidate): 同上。
  const wider = planRace(input({ parentMode: 'auto', mode: 'auto' }));
  assert.ok(wider.lanes.every((lane) => lane.mode === 'auto'));
});

test('FR-ORG-12 计划不对时明说原因；不是人发起的排在最前', () => {
  const [first, second, third] = [
    { id: 'a', driverId: 'x' },
    { id: 'b', driverId: 'y' },
    { id: 'c', driverId: 'z' },
  ];
  assert.equal(code(() => planRace({ ...input({ requestedBy: BOT }), title: '' })), 'needs-human');
  assert.equal(code(() => planRace(input({ title: '  ' }))), 'empty');
  assert.equal(code(() => planRace(input({ prompt: '' }))), 'empty');
  assert.equal(code(() => planRace(input({ environmentId: ' ' }))), 'missing-environment');
  assert.equal(code(() => planRace(input({ raceId: '-x' }))), 'bad-id');
  assert.equal(code(() => planRace(input({ raceId: 'a..b' }))), 'bad-id');
  assert.equal(code(() => planRace(input({ raceId: 'x'.repeat(33) }))), 'bad-id');
  assert.equal(code(() => planRace(input({ contestants: [{ id: 'a.', driverId: 'x' }, second!] }))), 'bad-id');
  assert.equal(code(() => planRace(input({ base: { ref: 'main', sha: 'zzz' } }))), 'bad-base');
  assert.equal(code(() => planRace(input({ base: { ref: ' ', sha: 'c0ffee1' } }))), 'bad-base');
  assert.equal(code(() => planRace(input({ prompt: 'x'.repeat(32_001) }))), 'prompt-too-long');
  assert.equal(code(() => planRace(input({ limits: { maxLanes: 0 } }))), 'bad-limits');
  assert.equal(code(() => planRace(input({ limits: { maxDiffBytes: 1.5 } }))), 'bad-limits');
  assert.equal(code(() => planRace(input({ contestants: [first!] }))), 'too-few-lanes');
  assert.equal(code(() => planRace(input({ contestants: [] }))), 'too-few-lanes');
  assert.equal(code(() => planRace(input({ limits: { maxLanes: 2 }, contestants: [first!, second!, third!] }))), 'too-many-lanes');
  assert.equal(code(() => planRace(input({ contestants: [{ id: 'a', driverId: 'x' }, { id: 'a', driverId: 'y' }] }))), 'duplicate-lane');
  assert.equal(code(() => planRace(input({ contestants: [{ id: 'a', driverId: 'x' }, { id: 'b', driverId: 'x' }] }))), 'duplicate-contestant');
  assert.equal(code(() => planRace(input({ contestants: [{ id: 'a', driverId: 'x', model: 'm' }, { id: 'b', driverId: 'x', model: ' m ' }] }))), 'duplicate-contestant');
  assert.equal(code(() => planRace(input({ contestants: [{ id: 'a', driverId: ' ' }, second!] }))), 'bad-contestant');
  assert.equal(code(() => planRace(input({ checks: [{ name: 'tests' }, { name: ' tests ' }] }))), 'bad-check');
  assert.equal(code(() => planRace(input({ checks: [{ name: '' }] }))), 'bad-check');
});

test('FR-ORG-12 比较：只认调用方跑出来的结果；别的车道都不能发布时，唯一能发布的是胜出者', () => {
  const plan = planRace(input());
  const verdict = compareRace(plan, [outcome('codex'), outcome('claude', { state: 'timeout' })]);
  assert.equal(verdict.winner, 'codex');
  assert.equal(verdict.decision, 'unopposed');
  assert.equal(verdict.needsHuman, false);
  assert.deepEqual(verdict.ranking, ['codex', 'claude']);
  assert.equal(verdict.lanes[1]?.eligible, false);
  assert.deepEqual(verdict.lanes[0]?.checks, [
    { name: 'tests', required: true, status: 'passed' },
    { name: 'lint', required: false, status: 'passed' },
  ]);
});

test('FR-ORG-12 按证据分高下：非必需的检查没过的排在后面', () => {
  const plan = planRace(input());
  const verdict = compareRace(plan, [outcome('codex', { checks: { tests: 'passed', lint: 'failed' } }), outcome('claude')]);
  assert.equal(verdict.winner, 'claude');
  assert.equal(verdict.decision, 'evidence');
  assert.deepEqual(verdict.ranking, ['claude', 'codex']);
  assert.equal(verdict.lanes[0]?.optionalFailed, 1);
  assert.equal(verdict.lanes[0]?.eligible, true);
});

test('FR-ORG-12 分不出高下时交给人来挑，不按改动大小替人决定', () => {
  const plan = planRace(input());
  const outcomes = [outcome('codex', { diff: { files: 1, additions: 5, deletions: 0, bytes: 100 } }), outcome('claude')];
  const tie = compareRace(plan, outcomes);
  assert.equal(tie.winner, null);
  assert.equal(tie.decision, 'human');
  assert.equal(tie.reason, 'tie');
  assert.equal(tie.needsHuman, true);
  // 明确要求按改动大小分，而且最小的是唯一的，才算分出高下。
  const broken = compareRace(plan, outcomes, { tieBreak: 'smallest-diff' });
  assert.equal(broken.winner, 'codex');
  assert.equal(broken.decision, 'tie-break');
  assert.equal(broken.needsHuman, false);
  const still = compareRace(plan, [outcome('codex'), outcome('claude')], { tieBreak: 'smallest-diff' });
  assert.equal(still.winner, null);
  assert.equal(still.reason, 'tie');
});

test('FR-ORG-12 不能发布的理由逐条写出来：必需的检查、改动超限、读不到分支头、没跑完', () => {
  const plan = planRace(input());
  const cases: [LaneOutcome, RegExp][] = [
    [outcome('codex', { checks: { tests: 'failed', lint: 'passed' } }), /必需的检查 tests 没过/],
    [outcome('codex', { checks: { tests: 'skipped' } }), /必需的检查 tests 被跳过/],
    [outcome('codex', { checks: {} }), /必需的检查 tests 没有结果/],
    [outcome('codex', { diff: { files: 1, additions: 1, deletions: 0, bytes: 524_289 } }), /改动太大（524289 字节，上限 524288）/],
    [outcome('codex', { headSha: null }), /读不到分支头/],
    [outcome('codex', { headSha: 'not-a-sha' }), /读不到分支头/],
    [outcome('codex', { diff: null }), /没有改动统计/],
    [outcome('codex', { state: 'failed' }), /没有跑完/],
    [outcome('codex', { state: 'cancelled' }), /被取消/],
  ];
  for (const [bad, expected] of cases) {
    const verdict = compareRace(plan, [bad, outcome('claude', { state: 'timeout' })]);
    assert.equal(verdict.winner, null, expected.source);
    assert.equal(verdict.reason, 'none-eligible', expected.source);
    assert.equal(verdict.needsHuman, true, expected.source);
    assert.match(reasons(verdict, 'codex'), expected);
    assert.equal(verdict.lanes[0]?.requiredFailed, 0 + (bad.checks.tests === 'failed' ? 1 : 0), expected.source);
  }
  // 没跑完的车道，就算带着通过的结果也不能发布。
  const early = compareRace(plan, [outcome('codex', { state: 'timeout', checks: { tests: 'passed', lint: 'passed' } }), outcome('claude')]);
  assert.equal(early.winner, 'claude');
  assert.equal(early.lanes[0]?.eligible, false);
});

test('FR-ORG-12 没有必需的检查就没有尺子：不排名次，交给人', () => {
  const plan: RacePlan = planRace(input({ checks: [{ name: 'lint', required: false }] }));
  const verdict = compareRace(plan, [outcome('codex'), outcome('claude')]);
  assert.equal(verdict.reason, 'no-evidence');
  assert.equal(verdict.winner, null);
  assert.equal(verdict.needsHuman, true);
  // 跑完了、查得到分支头：人还是可以选，只是得明确越过。
  assert.ok(verdict.lanes.every((lane) => lane.publishable && !lane.eligible));
  assert.match(reasons(verdict, 'codex'), /没有定必需的检查/);
});

test('FR-ORG-12 还有车道没交结果时不定胜出者', () => {
  const verdict = compareRace(planRace(input()), [outcome('codex')]);
  assert.equal(verdict.reason, 'pending');
  assert.equal(verdict.winner, null);
  assert.equal(verdict.needsHuman, false);
  assert.equal(verdict.lanes[1]?.outcome, null);
});

test('FR-ORG-12 结果要对得上计划；尺子只用计划里定好的检查', () => {
  const plan = planRace(input());
  assert.equal(code(() => compareRace(plan, [outcome('gemini')])), 'unknown-lane');
  assert.equal(code(() => compareRace(plan, [outcome('codex'), outcome('codex')])), 'duplicate-outcome');
  assert.equal(code(() => compareRace(plan, [outcome('codex', { checks: { tests: 'green' as never } })])), 'bad-outcome');
  assert.equal(code(() => compareRace(plan, [outcome('codex', { diff: { files: -1, additions: 0, deletions: 0, bytes: 0 } })])), 'bad-outcome');
  // 计划外的检查结果不参与比较。
  const verdict = compareRace(plan, [outcome('codex', { checks: { tests: 'passed', lint: 'passed', e2e: 'failed' } }), outcome('claude')]);
  assert.equal(verdict.reason, 'tie');
  assert.deepEqual(verdict.lanes[0]?.checks.map((check) => check.name), ['tests', 'lint']);
});

test('FR-ORG-12 由人挑：可以不采纳自动判定的；不能发布的要明确越过；没跑完的不能选', () => {
  const plan = planRace(input());
  const tie = compareRace(plan, [outcome('codex', { headSha: HEAD_B }), outcome('claude')]);
  assert.equal(code(() => chooseRaceWinner(tie, 'codex', BOT)), 'needs-human');
  assert.equal(code(() => chooseRaceWinner(tie, 'gemini', HUMAN)), 'unknown-lane');
  const chosen = chooseRaceWinner(tie, 'codex', HUMAN);
  assert.equal(chosen.winner, 'codex');
  assert.equal(chosen.decision, 'human');
  assert.equal(chosen.overridden, false);
  assert.equal(chosen.needsHuman, false);
  // 原来的判定不被改动。
  assert.equal(tie.winner, null);

  const failed = compareRace(plan, [
    outcome('codex', { checks: { tests: 'failed', lint: 'passed' } }),
    outcome('claude', { state: 'timeout', headSha: null }),
  ]);
  assert.equal(code(() => chooseRaceWinner(failed, 'codex', HUMAN)), 'not-eligible');
  const overridden = chooseRaceWinner(failed, 'codex', HUMAN, { override: true });
  assert.equal(overridden.winner, 'codex');
  assert.equal(overridden.overridden, true);
  // 没跑完、读不到分支头的：越过也不行，那一份根本没法发布。
  assert.equal(code(() => chooseRaceWinner(failed, 'claude', HUMAN, { override: true })), 'not-eligible');
});

test('FR-ORG-12 发布守卫：只能由人发起，而且发布的就是比较过的那一份', () => {
  const plan = planRace(input());
  const verdict = compareRace(plan, [outcome('codex', { headSha: HEAD_B }), outcome('claude', { state: 'failed' })]);
  assert.deepEqual(assertCanPublish({ requestedBy: HUMAN, verdict, currentHeadSha: ` ${HEAD_B.toUpperCase()} ` }), { laneId: 'codex', headSha: HEAD_B });
  assert.equal(code(() => assertCanPublish({ requestedBy: BOT, verdict, currentHeadSha: HEAD_B })), 'needs-human');
  assert.equal(code(() => assertCanPublish({ requestedBy: HUMAN, verdict, currentHeadSha: HEAD_A })), 'head-moved');
  assert.equal(code(() => assertCanPublish({ requestedBy: HUMAN, verdict, currentHeadSha: null })), 'head-unknown');
  assert.equal(code(() => assertCanPublish({ requestedBy: HUMAN, verdict, currentHeadSha: 'abc' })), 'head-unknown');
  const pending = compareRace(plan, []);
  assert.equal(code(() => assertCanPublish({ requestedBy: HUMAN, verdict: pending, currentHeadSha: HEAD_B })), 'no-winner');
});

test('FR-ORG-12 摘要是给界面的一段话：只有查出来的数字，中英文都有', () => {
  const plan = planRace(input());
  const verdict = compareRace(plan, [
    outcome('codex', { checks: { tests: 'passed', lint: 'failed' } }),
    outcome('claude', { diff: { files: 12, additions: 240, deletions: 31, bytes: 9_000 } }),
  ]);
  const text = formatRaceSummary(verdict);
  assert.equal(
    text,
    [
      '竞速「修复登录跳转」：建议发布「claude」（别的能发布的车道有非必需的检查没过）。',
      '✓ codex（codex / gpt-x）；10 个文件，+100 −20；tests 通过、lint 没过（非必需）',
      '✓ claude（claude-code / sonnet）；12 个文件，+240 −31；tests 通过、lint 通过（非必需）',
    ].join('\n'),
  );
  assert.equal(
    formatRaceSummary(verdict, 'en'),
    [
      'Race “修复登录跳转”: publish “claude” (other publishable lanes failed an optional check).',
      '✓ codex（codex / gpt-x）; 10 file(s), +100 −20; tests passed, lint failed (optional)',
      '✓ claude（claude-code / sonnet）; 12 file(s), +240 −31; tests passed, lint passed (optional)',
    ].join('\n'),
  );
  // 不能发布的车道把理由逐条写出来；分不出高下、没有能发布的、还没跑完各有一句。
  const failed = compareRace(plan, [outcome('codex', { checks: { tests: 'skipped' } }), outcome('claude', { state: 'timeout', headSha: null })]);
  assert.equal(
    formatRaceSummary(failed),
    [
      '竞速「修复登录跳转」：没有能发布的车道。',
      '✗ codex（codex / gpt-x）；必需的检查 tests 被跳过',
      '✗ claude（claude-code / sonnet）；超时；读不到分支头，没法确认要发布的就是比较过的这一份',
    ].join('\n'),
  );
  assert.match(formatRaceSummary(compareRace(plan, [outcome('codex'), outcome('claude')])), /^竞速「修复登录跳转」：2 条车道都能发布，分不出高下。请比较改动后选一条。/);
  assert.match(formatRaceSummary(compareRace(plan, [])), /^竞速「修复登录跳转」：还有车道没跑完。/);
});
