import {
  RpcError, type RaceComparison, type RaceLaneSummary, type RaceLaneBlock,
} from '@marina/contracts';
import { git, GitError, parseDiffFiles } from '@marina/git-core';
import { assembleChangePackage } from '@marina/review-core';
import { assertCanPublish, chooseRaceWinner, compareRace, type LaneOutcome } from '@marina/delegation-core';
import { fingerprint } from '../delegation/journal.ts';
import { readGit } from '../workspace/git.ts';
import { holdWorkspace } from '../workspace/usage.ts';
import { checkoutKey } from '../workspace/checkout.ts';
import { threadBlock } from '../managed.ts';
import { winnerWorkspaceVersion, type WinnerSnapshot } from './publish.ts';
import type { Run, Runs } from './runs.ts';
import { requireRaceHost } from './methods.ts';

type Seen = { lane: RaceComparison; bound?: WinnerSnapshot };
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const conflict = () => new RpcError('conflict', '竞速或工作树已变化，请刷新差异并重新选择。');

function snapshot(runs: Runs, run: Run, item: RaceLaneSummary) {
  const id = item.childThreadId!;
  const task = runs.service.journal.byId(item.taskId);
  const stored = task.race;
  if (!stored || stored.id !== run.summary.raceId || stored.commit !== run.plan.base.sha ||
      task.child !== id || !stored.turn || task.input.threadId !== run.summary.threadId) return;
  const current = runs.service.journal.raceTurn(task);
  const turn = stored.delivered ?? current;
  if (!turn || turn.turn !== stored.turn || !oid.test(turn.start_tree) || !oid.test(turn.end_head) || !oid.test(turn.end_tree)) return;
  // 历史记录仍按交付时的树对比。只有当前回合与它一致时，才继续核对工作树并允许选择。
  return { turn, live: !!current && fingerprint(current) === fingerprint(turn) };
}

async function readLane(runs: Runs, run: Run, item: RaceLaneSummary): Promise<Seen> {
  const lane: RaceComparison = { ...item, diff: [], additions: 0, deletions: 0, bytes: 0, eligible: false,
    blocked: null, version: null, head: null, branch: null, includesUncommitted: false };
  const block = (blocked: RaceLaneBlock) => ({ lane: { ...lane, blocked } });
  if (item.waitingForCheckpoint) return block('checkpoint');
  if (item.state !== 'completed' || !item.childThreadId) {
    return block(['starting', 'running', 'waiting', 'stopping', 'unknown'].includes(item.state) ? 'running' : 'failed');
  }
  const { ctx } = runs, id = item.childThreadId;
  const core = ctx.orchestrator;
  const release = holdWorkspace(core, id);
  try {
    const { base, limits, project } = run.plan;
    const child = core.getThread(id), work = core.modules.workspace.getWorktree(id);
    if (!work || !child || child.isArchived || !work.ready || work.path !== child.cwd || work.projectRoot !== project ||
        !work.checkoutKey || checkoutKey(work.path) !== work.checkoutKey || work.branch !== child.branch) return block('unavailable');
    const record = snapshot(runs, run, item);
    if (!record) return block('checkpoint');
    const { turn } = record;
    const { end_head: head, end_tree: tree } = turn;
    lane.head = head;
    lane.branch = work.branch;
    const read = async (...args: string[]) => {
      const result = await git(args, { cwd: work.path, reviewRead: true, maxOutputBytes: limits.maxDiffBytes });
      requireRaceHost(ctx);
      return result.stdout;
    };
    if (work.baseCommit !== base.sha || turn.start_head !== base.sha ||
        (await read('rev-parse', base.sha + '^{tree}')).trim() !== turn.start_tree ||
        (head !== base.sha && (await read('merge-base', base.sha, head)).trim() !== base.sha)) return block('base');
    lane.includesUncommitted = (await read('rev-parse', head + '^{tree}')).trim() !== tree;
    // 比较共同基点与回合结束树。只读提交或只看 git status 都会丢失一部分改动。
    const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--ignore-submodules=none'];
    const range = [base.sha, tree, '--'];
    const patch = await read(...diff, '--full-index', '--src-prefix=a/', '--dst-prefix=b/', ...range);
    lane.bytes = Buffer.byteLength(patch);
    if (!patch) return block('empty');
    if (patch.split('\n').length > 30_000 || lane.bytes > limits.maxDiffBytes) return block('large');
    if (patch.includes('\uFFFD')) return block('binary');
    const names = parseDiffFiles('', await read(...diff, '--name-status', '-z', ...range));
    const pkg = assembleChangePackage({
      source: 'branch', threadId: id, base: base.sha, head: tree, diffText: patch,
      evidence: { status: 'missing', checks: [], boundCheckpointId: null, generatedAt: 0, expiredAt: null },
    });
    if (!names.length || names.length !== pkg.diff.length) return block('unavailable');
    for (const [i, file] of pkg.diff.entries()) {
      const name = names[i]!;
      file.path = name.path;
      file.oldPath = name.oldPath ?? null;
      file.status = name.status === 'copied' ? 'added' : name.status;
    }
    lane.diff = pkg.diff;
    lane.additions = pkg.additions;
    lane.deletions = pkg.deletions;
    if (pkg.diff.some(file => file.isBinary)) return block('binary');
    if (run.summary.published) return block('published');
    if (!record.live) return block('changed');
    const current = await winnerWorkspaceVersion(ctx, id, head, tree);
    if (!current) return block('changed');
    if (run.summary.state !== 'finished') return block('running');
    const version = fingerprint([run.summary.raceId, run.summary.lanes.map(l => [l.taskId, l.attemptId, l.state]),
      item.taskId, id, work.id, work.branch, base.sha, turn, pkg.hash, current]);
    lane.eligible = true;
    lane.version = version;
    return { lane, bound: { taskId: item.taskId, childThreadId: id, head, tree, version, base: base.sha, branch: work.branch } };
  } catch (error) {
    return block(error instanceof GitError && error.code === 'output-too-large' ? 'large' : 'unavailable');
  } finally {
    release();
  }
}

async function compare(runs: Runs, raceId: string) {
  const run = runs.get(raceId);
  const results: Seen[] = [];
  for (const item of run.summary.lanes) {
    results.push(await readLane(runs, run, item));
    requireRaceHost(runs.ctx);
  }
  const fresh = runs.get(raceId);
  if (fingerprint(run.summary) !== fingerprint(fresh.summary)) throw conflict();
  const outcomes: LaneOutcome[] = results.map(({ lane }, i) => ({
    laneId: run.plan.lanes[i]!.id, state: lane.state === 'completed' ? 'finished' :
      lane.state === 'stopped' ? 'cancelled' : 'failed',
    headSha: lane.head,
    diff: lane.eligible ? { files: lane.diff.length, additions: lane.additions, deletions: lane.deletions, bytes: lane.bytes } : null,
    checks: { snapshot: lane.eligible ? 'passed' : 'failed' },
  }));
  // 核对的是快照是否完整，不声称项目测试已经通过，也不根据增删行数自动发布。
  const verdict = compareRace(run.plan, outcomes);
  return { race: run.summary, results, verdict };
}

export async function getComparison(runs: Runs, raceId: string, local: boolean) {
  const { race, results } = await compare(runs, raceId);
  let remotes: string[] = [];
  if (local && runs.thread.projectId && !race.published) {
    try {
      const names = await readGit(runs.thread.projectId, ['remote']);
      remotes = names.split('\n').filter(n => /^[\w][\w./-]{0,255}$/.test(n));
    } catch { /* 离线时仍可查看已完成的差异。 */ }
  }
  requireRaceHost(runs.ctx);
  return { race, lanes: results.map(r => r.lane), remotes };
}

export function inspector(runs: Runs, raceId: string) {
  return async (taskId: string): Promise<WinnerSnapshot> => {
    const { race, results, verdict } = await compare(runs, raceId);
    const core = runs.ctx.orchestrator;
    const parent = core.store.getThread(race.threadId);
    if (!parent || threadBlock(core, parent) || !runs.service.links.eligible(race.threadId) ||
        race.state !== 'finished' || race.published) throw conflict();
    const i = results.findIndex(r => r.lane.taskId === taskId);
    const candidate = results[i]?.bound;
    if (!candidate || !verdict.lanes[i]?.eligible) throw conflict();
    const actor = { kind: 'human' as const, deviceId: 'local' };
    const picked = chooseRaceWinner(verdict, verdict.lanes[i]!.lane.id, actor);
    assertCanPublish({ requestedBy: actor, verdict: picked, currentHeadSha: candidate.head });
    return candidate;
  };
}
