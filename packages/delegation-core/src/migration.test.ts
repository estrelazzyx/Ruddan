import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes, planThreadMigration } from './migration.ts';
import type { MigrationItem, MigrationPlan, MigrationRepo, MigrationSource, MigrationTarget } from './migration.ts';
import type { EnvironmentLink } from './links.ts';

const LINK: EnvironmentLink = { id: 'l1', from: 'mac', to: 'box', level: 'supervised' };

const repo = (patch: Partial<MigrationRepo> = {}): MigrationRepo => ({
  branch: 'feature/login',
  unpushedCommits: 2,
  unpushedBytes: 40_000,
  uncommittedPaths: ['src/login.ts', 'src/login.test.ts'],
  uncommittedBytes: 3_000,
  ignoredPaths: ['.env', 'node_modules/', 'dist/'],
  stashCount: 1,
  ...patch,
});

const source = (patch: Partial<MigrationSource> = {}): MigrationSource => ({
  environmentId: 'mac',
  repo: repo(),
  canResume: true,
  runningTasks: 0,
  ...patch,
});

const target = (patch: Partial<MigrationTarget> = {}): MigrationTarget => ({
  environmentId: 'box',
  hasRepo: true,
  canResume: true,
  ...patch,
});

const planOf = (from: MigrationSource = source(), to: MigrationTarget = target(), maxBytes = 1_000_000, link: EnvironmentLink | null = LINK): MigrationPlan =>
  planThreadMigration(from, to, { maxBytes, link });
const ids = (items: readonly MigrationItem[]): string[] => items.map((item) => item.id);
const codes = (plan: MigrationPlan): string[] => plan.blockers.map((blocker) => blocker.code);
const pick = (plan: MigrationPlan, id: MigrationItem['id']): MigrationItem | undefined =>
  [...plan.preserved, ...plan.lost, ...plan.staysBehind].find((item) => item.id === id);

test('FR-THR-09 G-12 迁移前列出会保留什么、会丢失什么、什么留在原机，并且永远要用户确认', () => {
  const plan = planOf();
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.requirements, ['confirm']);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(ids(plan.preserved), ['branch', 'unpushed-commits', 'uncommitted', 'context']);
  assert.deepEqual(ids(plan.staysBehind), ['ignored', 'stashes', 'worktree']);
  assert.deepEqual(ids(plan.lost), []);
  assert.equal(plan.needsConfirmation, true);
  assert.deepEqual([plan.from, plan.to], ['mac', 'box']);
  assert.deepEqual(plan.bytes, { unpushed: 40_000, uncommitted: 3_000, total: 43_000, limit: 1_000_000 });
  // 被忽略的文件留在原机，文件名列出来，让人知道到了那边要自己重建什么。
  assert.equal(pick(plan, 'ignored')?.detail.zh, '.env、node_modules/、dist/');
  assert.equal(pick(plan, 'uncommitted')?.detail.zh, 'src/login.ts、src/login.test.ts');
  assert.equal(pick(plan, 'branch')?.detail.zh, 'feature/login');
  assert.equal(pick(plan, 'unpushed-commits')?.detail.zh, '2 个，约 39 KB');
});

test('FR-THR-09 没有链接、链接方向反了、或者本来就在目标环境上，都搬不了', () => {
  const noLink = planOf(source(), target(), 1_000_000, null);
  assert.equal(noLink.ready, false);
  assert.deepEqual(codes(noLink), ['no-link']);
  assert.deepEqual(noLink.requirements, ['link', 'confirm']);
  assert.match(noLink.blockers[0]?.message.zh ?? '', /环境 mac 与环境 box 之间没有链接/);

  const reversed = planOf(source(), target(), 1_000_000, { ...LINK, from: 'box', to: 'mac' });
  assert.deepEqual(codes(reversed), ['no-link']);
  const elsewhere = planOf(source(), target(), 1_000_000, { ...LINK, to: 'laptop' });
  assert.deepEqual(codes(elsewhere), ['no-link']);

  const same = planOf(source(), target({ environmentId: 'mac' }));
  assert.deepEqual(codes(same), ['same-environment']);
  assert.equal(same.ready, false);
});

test('FR-THR-09 超过体积上限时先要求推送分支；推送之后就能搬', () => {
  const over = planOf(source(), target(), 30_000);
  assert.deepEqual(over.requirements, ['push-branch', 'confirm']);
  assert.equal(over.ready, true);
  assert.equal(over.bytes.total > over.bytes.limit, true);

  const pushed = planOf(source({ repo: repo({ unpushedCommits: 0, unpushedBytes: 0 }) }), target(), 30_000);
  assert.deepEqual(pushed.requirements, ['confirm']);
  assert.equal(pushed.ready, true);
  assert.equal(ids(pushed.preserved).includes('unpushed-commits'), false);

  // 正好等于上限不算超。
  assert.deepEqual(planOf(source(), target(), 43_000).requirements, ['confirm']);
});

test('FR-THR-09 未提交的改动本身就超过上限：推送了也带不走，如实说搬不了', () => {
  const plan = planOf(source({ repo: repo({ uncommittedBytes: 50_000 }) }), target(), 30_000);
  assert.equal(plan.ready, false);
  assert.deepEqual(codes(plan), ['too-large']);
  assert.deepEqual(plan.requirements, ['confirm']);
  assert.match(plan.blockers[0]?.message.zh ?? '', /未提交的改动约 49 KB，超过上限 29 KB/);
  // 只有未提交的改动、没有没推送的提交时也是一样。
  const onlyUncommitted = planOf(source({ repo: repo({ unpushedCommits: 0, unpushedBytes: 0, uncommittedBytes: 50_000 }) }), target(), 30_000);
  assert.deepEqual(codes(onlyUncommitted), ['too-large']);
});

test('FR-THR-09 游离头指针：提交没有分支可以跟着走', () => {
  const plan = planOf(source({ repo: repo({ branch: null }) }));
  assert.equal(plan.ready, false);
  assert.deepEqual(codes(plan), ['detached-head']);
  assert.equal(ids(plan.preserved).includes('branch'), false);
});

test('FR-THR-09 会丢的东西如实列出：对话上下文、正在跑的任务', () => {
  const cannotResumeHere = planOf(source({ canResume: false }));
  assert.deepEqual(ids(cannotResumeHere.lost), ['context']);
  assert.equal(ids(cannotResumeHere.preserved).includes('context'), false);
  const cannotResumeThere = planOf(source(), target({ canResume: false }));
  assert.deepEqual(ids(cannotResumeThere.lost), ['context']);

  const busy = planOf(source({ runningTasks: 2 }));
  assert.deepEqual(busy.requirements, ['stop-tasks', 'confirm']);
  assert.deepEqual(ids(busy.lost), ['running-tasks']);
  assert.equal(pick(busy, 'running-tasks')?.detail.zh, '2 个后台任务或开发服务器');

  const fresh = planOf(source({ repo: repo({ stashCount: 0, ignoredPaths: [] }) }));
  assert.deepEqual(ids(fresh.staysBehind), ['worktree']);
});

test('FR-THR-09 临时线程与目标环境还没有仓库的情况', () => {
  const scratch = planOf(source({ repo: null }));
  assert.equal(scratch.ready, true);
  assert.deepEqual(ids(scratch.preserved), ['context']);
  assert.deepEqual(scratch.staysBehind, []);
  assert.deepEqual(scratch.bytes, { unpushed: 0, uncommitted: 0, total: 0, limit: 1_000_000 });

  const clone = planOf(source(), target({ hasRepo: false }));
  assert.equal(ids(clone.preserved).at(-1), 'target-repo');
  // 临时线程不涉及仓库，就不提这件事。
  assert.equal(ids(planOf(source({ repo: null }), target({ hasRepo: false })).preserved).includes('target-repo'), false);
});

test('FR-THR-09 输入不合法直接报错，不会变成一份看起来正常的计划', () => {
  assert.throws(() => planOf(source({ environmentId: ' ' })), TypeError);
  assert.throws(() => planOf(source(), target({ environmentId: '' })), TypeError);
  assert.throws(() => planOf(source(), target(), -1), TypeError);
  assert.throws(() => planOf(source({ runningTasks: -1 })), /后台任务数/);
  assert.throws(() => planOf(source({ repo: repo({ unpushedCommits: -2 }) })), /未推送的提交数/);
  assert.throws(() => planOf(source({ repo: repo({ unpushedBytes: Number.NaN }) })), /未推送的提交大小/);
  assert.throws(() => planOf(source({ repo: repo({ stashCount: 1.5 }) })), /暂存条数/);
});

test('大小写成带单位的短句', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB');
  assert.equal(formatBytes(10 * 1024 * 1024), '10 MB');
  assert.equal(formatBytes(3 * 1024 ** 3), '3.0 GB');
});
