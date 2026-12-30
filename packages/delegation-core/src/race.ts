/**
 * 竞速（FR-ORG-12）。
 *
 * 同一个任务交给几个不同的智能体，各自在自己的工作树里做，做完按证据比较，发布胜出的那一条。
 * 这里只产出计划、判定和发布前的守卫；建工作树、起线程、跑检查、推送都由调用方去做。
 * - 同一场竞速里，任务、起点、运行模式对所有车道一字不差，否则比出来的不是智能体之间的差别。
 * - 只能由人发起：同一个任务跑几遍，额度就花几倍。
 * - 比较只看调用方自己跑出来的证据（检查结果、改动大小），不采信智能体对自己成果的说法。
 *   没有必需的检查时不排名次；几条车道分不出高下时交给人来挑，不按 diff 大小替人决定。
 * - 发布和合并一样：只能由人发起，而且发布的就是比较过的那一份（分支头没有动）。
 */
import type { Localized } from './i18n.ts';
import { assertMode, stricter } from './mode.ts';
import type { PermissionMode } from './mode.ts';
import type { Actor } from './task.ts';

const t = (zh: string, en: string): Localized => ({ zh, en });

/** 车道的模式默认是监督。写成常量是为了在契约给这个取值改名时编译不过。 */
const SUPERVISED = 'supervised' satisfies PermissionMode;

/** 标识的写法：字母或数字开头和结尾，中间可以是字母、数字、点、下划线、连字符，1 到 32 个字符。不以减号开头，可以直接用在分支名和命令行参数里。 */
const ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/;
/** 7 位缩写到完整的 64 位提交号都认；比较时不分大小写，但两边要一样长。 */
const SHA = /^[0-9a-f]{7,64}$/;

export interface RaceContestant {
  /** 车道的标识，用在标题里。 */
  id: string;
  /** 驱动标识，与 planDelegation 的 driverId 是同一个含义。 */
  driverId: string;
  /** 这个驱动下用哪个模型；驱动不支持选模型时省略。 */
  model?: string;
}

export interface RaceCheckSpec {
  /** 检查的名字，例如 tests、typecheck。 */
  name: string;
  /** 必需的检查没过，这条车道就不能发布。省略时是必需。 */
  required?: boolean;
}

export interface RaceLimits {
  /** 最多几条车道。 */
  maxLanes: number;
  /** 每条车道的改动上限（diff 的字节数）。超出的不参与比较。 */
  maxDiffBytes: number;
  /** 任务描述的上限（字符数）。 */
  maxPromptChars: number;
}

export const DEFAULT_RACE_LIMITS: RaceLimits = { maxLanes: 4, maxDiffBytes: 524_288, maxPromptChars: 32_000 };

export interface RaceInput {
  raceId: string;
  project: string;
  environmentId: string;
  title: string;
  prompt: string;
  /** 所有车道共同的起点：分支名和那一次的提交号。起点不同，比出来的就不只是智能体的差别。 */
  base: { ref: string; sha: string };
  contestants: readonly RaceContestant[];
  /** 比较用的尺子，开跑之前定好：之后只按这份清单逐项看结果。 */
  checks?: readonly RaceCheckSpec[];
  requestedBy: Actor;
  /** 发起竞速的那个线程的运行模式。车道的模式不得比它宽。 */
  parentMode: PermissionMode;
  /** 车道的运行模式，省略时是监督。 */
  mode?: PermissionMode;
  limits?: Partial<RaceLimits>;
}

export interface RaceLane {
  raceId: string;
  id: string;
  driverId: string;
  model: string | null;
  title: string;
  /** 与计划里的任务一字不差。 */
  prompt: string;
  /** 每条车道各用一个工作树：几条车道挤在同一个工作树里会互相覆盖对方的改动。 */
  placement: 'newWorktree';
  base: { ref: string; sha: string };
  environmentId: string;
  /** 所有车道同一个模式。 */
  mode: PermissionMode;
}

export interface RacePlan {
  raceId: string;
  project: string;
  environmentId: string;
  title: string;
  prompt: string;
  base: { ref: string; sha: string };
  lanes: RaceLane[];
  checks: { name: string; required: boolean }[];
  limits: RaceLimits;
  requestedBy: Actor;
}

export type RaceErrorCode =
  | 'needs-human'
  | 'empty'
  | 'missing-environment'
  | 'bad-id'
  | 'bad-base'
  | 'prompt-too-long'
  | 'bad-limits'
  | 'too-few-lanes'
  | 'too-many-lanes'
  | 'duplicate-lane'
  | 'duplicate-contestant'
  | 'bad-contestant'
  | 'bad-check'
  | 'unknown-lane'
  | 'duplicate-outcome'
  | 'bad-outcome'
  | 'not-eligible'
  | 'no-winner'
  | 'head-unknown'
  | 'head-moved';

export class RaceError extends Error {
  readonly code: RaceErrorCode;

  constructor(code: RaceErrorCode, message: string) {
    super(message);
    this.name = 'RaceError';
    this.code = code;
  }
}

function normaliseSha(sha: string): string | null {
  const lower = sha.trim().toLowerCase();
  return SHA.test(lower) ? lower : null;
}

function assertId(value: string, what: string): void {
  if (!ID.test(value) || value.includes('..')) throw new RaceError('bad-id', `${what}不合法：${value}。要用字母或数字开头和结尾，1 到 32 个字符`);
}

function resolveLimits(limits: Partial<RaceLimits> | undefined): RaceLimits {
  const merged = { ...DEFAULT_RACE_LIMITS, ...limits };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isInteger(value) || value < 1) throw new RaceError('bad-limits', `竞速的上限 ${key} 必须是正整数`);
  }
  return merged;
}

function resolveChecks(specs: readonly RaceCheckSpec[]): { name: string; required: boolean }[] {
  const seen = new Set<string>();
  return specs.map((spec) => {
    const name = spec.name.trim();
    if (name.length === 0 || name.length > 64) throw new RaceError('bad-check', '检查的名字不能为空，也不能超过 64 个字符');
    if (seen.has(name)) throw new RaceError('bad-check', `检查重复了：${name}`);
    seen.add(name);
    return { name, required: spec.required ?? true };
  });
}

/** 定出一场竞速怎么跑。只算计划，不建工作树、不起线程。 */
export function planRace(input: RaceInput): RacePlan {
  // 是谁发起的排在最前：不是人发起的竞速不需要再看别的条件。
  if (input.requestedBy.kind !== 'human') {
    throw new RaceError('needs-human', '竞速只能由人发起：同一个任务跑几遍，额度就花几倍');
  }
  const title = input.title.trim();
  const prompt = input.prompt.trim();
  if (title.length === 0 || prompt.length === 0) throw new RaceError('empty', '竞速的标题和任务不能为空');
  const limits = resolveLimits(input.limits);
  if (prompt.length > limits.maxPromptChars) {
    throw new RaceError('prompt-too-long', `任务太长：${prompt.length} 个字符，上限 ${limits.maxPromptChars}`);
  }
  if (input.environmentId.trim().length === 0) throw new RaceError('missing-environment', '竞速要指明跑在哪个环境上');
  assertId(input.raceId, '竞速标识');
  const baseSha = normaliseSha(input.base.sha);
  if (baseSha === null || input.base.ref.trim().length === 0) throw new RaceError('bad-base', '竞速的起点要写明分支名和提交号');
  if (input.contestants.length < 2) throw new RaceError('too-few-lanes', '竞速至少要两条车道');
  if (input.contestants.length > limits.maxLanes) {
    throw new RaceError('too-many-lanes', `最多 ${limits.maxLanes} 条车道，现在是 ${input.contestants.length} 条`);
  }
  for (const contestant of input.contestants) assertId(contestant.id, '车道标识');
  // 车道的模式默认是监督，或者由人指定得更宽，但不比发起它的线程更宽。
  const mode = stricter(
    assertMode(input.parentMode, '发起竞速的线程的运行模式'),
    assertMode(input.mode ?? SUPERVISED, '竞速的运行模式'),
  );
  const checks = resolveChecks(input.checks ?? []);
  const environmentId = input.environmentId.trim();
  const base = { ref: input.base.ref.trim(), sha: baseSha };
  const lanes: RaceLane[] = input.contestants.map((contestant) => ({
    raceId: input.raceId,
    id: contestant.id,
    driverId: contestant.driverId.trim(),
    model: contestant.model?.trim() || null,
    title: `[竞速 ${input.raceId}] ${title} · ${contestant.id}`,
    prompt,
    placement: 'newWorktree',
    base,
    environmentId,
    mode,
  }));
  const laneIds = new Set<string>();
  const contestants = new Set<string>();
  for (const lane of lanes) {
    if (lane.driverId.length === 0) throw new RaceError('bad-contestant', `车道 ${lane.id} 没有指明驱动`);
    if (laneIds.has(lane.id)) throw new RaceError('duplicate-lane', `车道标识重复：${lane.id}`);
    laneIds.add(lane.id);
    // 同一个驱动、同一个模型跑两遍，不是「不同的智能体」，只是多花一份额度。
    const key = `${lane.driverId}\u0000${lane.model ?? ''}`;
    if (contestants.has(key)) throw new RaceError('duplicate-contestant', `${lane.driverId}${lane.model === null ? '' : ` / ${lane.model}`} 出现了不止一次`);
    contestants.add(key);
  }
  return {
    raceId: input.raceId,
    project: input.project,
    environmentId,
    title,
    prompt,
    base,
    lanes,
    checks,
    limits,
    requestedBy: input.requestedBy,
  };
}

export type LaneState = 'finished' | 'failed' | 'timeout' | 'cancelled';
export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'unknown';

export interface LaneDiff {
  /** 改了几个文件。 */
  files: number;
  additions: number;
  deletions: number;
  /** diff 的大小，字节。 */
  bytes: number;
}

/**
 * 一条车道跑完之后的结果。必须由调用方自己在那条车道的分支上查出来、跑出来：
 * 智能体说「测试都过了」不算数。
 */
export interface LaneOutcome {
  laneId: string;
  state: LaneState;
  /** 比较时那条车道的分支头；读不到为 null。 */
  headSha: string | null;
  /** 相对起点的改动；没跑完的车道可以为 null。 */
  diff: LaneDiff | null;
  /** 每一项检查的结果，按检查名。没跑的检查不写，按「没有结果」处理。 */
  checks: Readonly<Record<string, CheckStatus>>;
}

const STATE_TEXT: Record<Exclude<LaneState, 'finished'>, Localized> = {
  failed: t('没有跑完', 'did not finish'),
  timeout: t('超时', 'timed out'),
  cancelled: t('被取消', 'was cancelled'),
};

const STATUS_TEXT: Record<CheckStatus, Localized> = {
  passed: t('通过', 'passed'),
  failed: t('没过', 'failed'),
  skipped: t('被跳过', 'skipped'),
  unknown: t('没有结果', 'no result'),
};

const DECISION_TEXT: Record<Exclude<RaceDecision, 'human' | 'none'>, Localized> = {
  unopposed: t('别的车道都不能发布', 'the only lane that can be published'),
  evidence: t('别的能发布的车道有非必需的检查没过', 'other publishable lanes failed an optional check'),
  'tie-break': t('改动最小', 'the smallest diff'),
};

export interface LaneVerdict {
  lane: RaceLane;
  outcome: LaneOutcome | null;
  /** 比较时那条车道的分支头，小写；读不到为 null。 */
  headSha: string | null;
  /** 跑完了、分支头和改动都查得到：发布之前至少要有这些。 */
  publishable: boolean;
  /** 可以发布：publishable，并且必需的检查都通过、改动在上限之内。 */
  eligible: boolean;
  /** 不能发布的原因，每条一句话；可以发布时是空数组。 */
  reasons: Localized[];
  /** 按计划里的尺子逐项列出的结果。 */
  checks: { name: string; required: boolean; status: CheckStatus }[];
  /** 必需的检查里没过的项数。 */
  requiredFailed: number;
  /** 非必需的检查里没过的项数。 */
  optionalFailed: number;
  diff: LaneDiff | null;
}

/** 胜出者是怎么定出来的。unopposed：别的车道都不能发布；evidence：别的能发布的车道有非必需的检查没过；tie-break：按改动大小分出的唯一最小；human：人选的；none：没有胜出者。 */
export type RaceDecision = 'unopposed' | 'evidence' | 'tie-break' | 'human' | 'none';
export type RaceReason = 'pending' | 'decided' | 'tie' | 'none-eligible' | 'no-evidence';
export type RaceTieBreak = 'human' | 'smallest-diff';

export interface RaceVerdict {
  raceId: string;
  title: string;
  lanes: LaneVerdict[];
  /** 可以发布的车道排在前面，名次相同的保持计划的先后。 */
  ranking: string[];
  winner: string | null;
  decision: RaceDecision;
  reason: RaceReason;
  /** 要人来定：分不出高下、没有能发布的车道、或者没有证据可排名。 */
  needsHuman: boolean;
  /** 胜出者是人在自动判定之外选的，包括越过「不能发布」的理由。 */
  overridden: boolean;
}

const STATUSES: readonly CheckStatus[] = ['passed', 'failed', 'skipped', 'unknown'];

function assertOutcome(outcome: LaneOutcome): void {
  const diff = outcome.diff;
  if (diff !== null && ![diff.files, diff.additions, diff.deletions, diff.bytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new RaceError('bad-outcome', `车道 ${outcome.laneId} 的改动统计不是非负整数`);
  }
  for (const [name, status] of Object.entries(outcome.checks)) {
    if (!STATUSES.includes(status)) throw new RaceError('bad-outcome', `车道 ${outcome.laneId} 的检查 ${name} 的结果不认识：${String(status)}`);
  }
}

function judgeLane(plan: RacePlan, lane: RaceLane, outcome: LaneOutcome | null): LaneVerdict {
  const reasons: Localized[] = [];
  const checks = plan.checks.map((spec) => ({ name: spec.name, required: spec.required, status: outcome?.checks[spec.name] ?? 'unknown' }));
  const headSha = outcome === null || outcome.headSha === null ? null : normaliseSha(outcome.headSha);
  const diff = outcome?.diff ?? null;
  if (outcome === null) reasons.push(t('还没有结果', 'no result yet'));
  else if (outcome.state !== 'finished') reasons.push(STATE_TEXT[outcome.state]);
  if (outcome !== null && headSha === null) {
    reasons.push(t('读不到分支头，没法确认要发布的就是比较过的这一份', 'the branch head is unknown, so what gets published cannot be matched to what was compared'));
  }
  if (outcome !== null && diff === null) reasons.push(t('没有改动统计', 'no diff summary'));
  if (diff !== null && diff.bytes > plan.limits.maxDiffBytes) {
    reasons.push(
      t(
        `改动太大（${diff.bytes} 字节，上限 ${plan.limits.maxDiffBytes}），没法逐项比较`,
        `the diff is too large to compare (${diff.bytes} bytes, limit ${plan.limits.maxDiffBytes})`,
      ),
    );
  }
  // 没有必需的检查就没有尺子：这时不排名次，也不按改动大小替人挑。
  if (!plan.checks.some((check) => check.required)) {
    reasons.push(t('计划里没有定必需的检查，没有证据可以排名', 'the plan has no required checks, so there is no evidence to rank by'));
  }
  for (const check of checks) {
    if (check.required && check.status !== 'passed') {
      reasons.push(
        t(`必需的检查 ${check.name} ${STATUS_TEXT[check.status].zh}`, `the required check ${check.name} ${STATUS_TEXT[check.status].en}`),
      );
    }
  }
  return {
    lane,
    outcome,
    headSha,
    publishable: outcome !== null && outcome.state === 'finished' && headSha !== null && diff !== null,
    eligible: reasons.length === 0,
    reasons,
    checks,
    requiredFailed: checks.filter((check) => check.required && check.status === 'failed').length,
    optionalFailed: checks.filter((check) => !check.required && check.status === 'failed').length,
    diff,
  };
}

/**
 * 按证据比较各条车道。尺子只用计划里定好的检查清单，结果只用调用方跑出来的。
 * 有车道还没有结果时不定胜出者；分不出高下时不替人挑（除非明确要求按改动大小分）。
 */
export function compareRace(
  plan: RacePlan,
  outcomes: readonly LaneOutcome[],
  options: { tieBreak?: RaceTieBreak } = {},
): RaceVerdict {
  const byLane = new Map<string, LaneOutcome>();
  for (const outcome of outcomes) {
    assertOutcome(outcome);
    if (!plan.lanes.some((lane) => lane.id === outcome.laneId)) throw new RaceError('unknown-lane', `这条车道不在计划里：${outcome.laneId}`);
    if (byLane.has(outcome.laneId)) throw new RaceError('duplicate-outcome', `车道 ${outcome.laneId} 的结果交了不止一次`);
    byLane.set(outcome.laneId, outcome);
  }
  const lanes = plan.lanes.map((lane) => judgeLane(plan, lane, byLane.get(lane.id) ?? null));
  const eligible = lanes.filter((lane) => lane.eligible);
  // 可以发布的排前面：非必需的检查没过的少的在前，一样多的保持计划的先后。
  const ranked = [...eligible].sort((a, b) => a.optionalFailed - b.optionalFailed);
  const ranking = [...ranked, ...lanes.filter((lane) => !lane.eligible)].map((lane) => lane.lane.id);

  let winner: string | null = null;
  let decision: RaceDecision = 'none';
  let reason: RaceReason;
  if (lanes.some((lane) => lane.outcome === null)) {
    reason = 'pending';
  } else if (eligible.length === 0) {
    reason = plan.checks.some((check) => check.required) ? 'none-eligible' : 'no-evidence';
  } else {
    const leaders = ranked.filter((lane) => lane.optionalFailed === ranked[0]?.optionalFailed);
    const sole = leaders.length === 1 ? leaders[0] : null;
    let tieBroken: LaneVerdict | null = null;
    if (sole === null && options.tieBreak === 'smallest-diff') {
      // 几条车道证据一样时，改动最小的那一条唯一最小才算分出高下。
      const smallest = Math.min(...leaders.map((lane) => lane.diff?.bytes ?? Number.MAX_SAFE_INTEGER));
      const smallestLanes = leaders.filter((lane) => lane.diff?.bytes === smallest);
      if (smallestLanes.length === 1) tieBroken = smallestLanes[0] ?? null;
    }
    const chosen = sole ?? tieBroken;
    if (chosen !== null) {
      winner = chosen.lane.id;
      if (sole === null) decision = 'tie-break';
      else decision = eligible.length === 1 ? 'unopposed' : 'evidence';
      reason = 'decided';
    } else {
      decision = 'human';
      reason = 'tie';
    }
  }
  return {
    raceId: plan.raceId,
    title: plan.title,
    lanes,
    ranking,
    winner,
    decision,
    reason,
    needsHuman: reason === 'tie' || reason === 'none-eligible' || reason === 'no-evidence',
    overridden: false,
  };
}

/**
 * 由人挑一条。可以不采纳自动判定的胜出者；要挑一条「不能发布」的（必需的检查没过、改动超限），
 * 得明确写 override: true，并且这条至少要跑完、分支头查得到。
 */
export function chooseRaceWinner(
  verdict: RaceVerdict,
  laneId: string,
  actor: Actor,
  options: { override?: boolean } = {},
): RaceVerdict {
  if (actor.kind !== 'human') throw new RaceError('needs-human', '竞速的胜出者只能由人来挑');
  const lane = verdict.lanes.find((entry) => entry.lane.id === laneId);
  if (lane === undefined) throw new RaceError('unknown-lane', `这条车道不在计划里：${laneId}`);
  if (!lane.publishable || (!lane.eligible && options.override !== true)) {
    throw new RaceError('not-eligible', `车道 ${laneId} 不能发布${lane.publishable ? '；确认要选它时带上 override' : ''}`);
  }
  return {
    ...verdict,
    winner: laneId,
    decision: 'human',
    reason: 'decided',
    needsHuman: false,
    overridden: !lane.eligible,
  };
}

/**
 * 能发布时返回胜出车道的分支头；不能时抛出 RaceError。
 * 比较之后那条车道的分支要是又动了，证据就不是这一份改动的了（同合并守卫，FR-GIT-06）。
 */
export function assertCanPublish(request: { requestedBy: Actor; verdict: RaceVerdict; currentHeadSha: string | null }): { laneId: string; headSha: string } {
  if (request.requestedBy.kind !== 'human') throw new RaceError('needs-human', '发布只能由人发起');
  const winner = request.verdict.winner;
  if (winner === null) throw new RaceError('no-winner', '还没有定下胜出者');
  const judged = request.verdict.lanes.find((lane) => lane.lane.id === winner)?.headSha ?? null;
  if (judged === null) throw new RaceError('head-unknown', '比较时没有读到分支头，没法确认要发布的是哪一份');
  const current = request.currentHeadSha === null ? null : normaliseSha(request.currentHeadSha);
  if (current === null) throw new RaceError('head-unknown', '读不到分支头，无法确认它没有移动');
  if (current !== judged) throw new RaceError('head-moved', '这条车道在比较之后又有新的提交，请重新比较');
  return { laneId: winner, headSha: judged };
}

/** 把比较结果写成界面上可以直接显示的一段话。只含调用方查出来的数字和这里自己的文案，不含任何智能体写的内容。 */
export function formatRaceSummary(verdict: RaceVerdict, locale: 'zh' | 'en' = 'zh'): string {
  const pick = (text: Localized): string => text[locale];
  const zh = locale === 'zh';
  const label = (lane: LaneVerdict): string => `${lane.lane.id}（${lane.lane.driverId}${lane.lane.model === null ? '' : ` / ${lane.lane.model}`}）`;
  const winner = verdict.lanes.find((lane) => lane.lane.id === verdict.winner);
  const eligible = verdict.lanes.filter((lane) => lane.eligible).length;
  let head: string;
  if (verdict.reason === 'pending') head = zh ? `竞速「${verdict.title}」：还有车道没跑完。` : `Race “${verdict.title}”: some lanes have not finished yet.`;
  else if (verdict.reason === 'tie') {
    head = zh
      ? `竞速「${verdict.title}」：${eligible} 条车道都能发布，分不出高下。请比较改动后选一条。`
      : `Race “${verdict.title}”: ${eligible} lane(s) are publishable and cannot be told apart. Compare the diffs and pick one.`;
  } else if (verdict.reason === 'none-eligible') {
    head = zh ? `竞速「${verdict.title}」：没有能发布的车道。` : `Race “${verdict.title}”: no lane can be published.`;
  } else if (verdict.reason === 'no-evidence') {
    head = zh
      ? `竞速「${verdict.title}」：没有必需的检查，没有证据可以排名。请比较改动后选一条。`
      : `Race “${verdict.title}”: there are no required checks, so there is nothing to rank by. Compare the diffs and pick one.`;
  } else if (winner !== undefined) {
    let how = zh ? '人选的' : 'chosen by you';
    if (verdict.decision !== 'human' && verdict.decision !== 'none') how = pick(DECISION_TEXT[verdict.decision]);
    head = zh
      ? `竞速「${verdict.title}」：建议发布「${winner.lane.id}」（${how}）。`
      : `Race “${verdict.title}”: publish “${winner.lane.id}” (${how}).`;
  } else {
    head = '';
  }
  const separator = zh ? '；' : '; ';
  const optional = zh ? '（非必需）' : ' (optional)';
  const lines = verdict.lanes.map((lane) => {
    const name = label(lane);
    if (!lane.eligible) return `✗ ${name}${separator}${lane.reasons.map(pick).join(separator)}`;
    const diff = lane.diff;
    let size = '';
    if (diff !== null) {
      size = zh ? `${diff.files} 个文件，+${diff.additions} −${diff.deletions}` : `${diff.files} file(s), +${diff.additions} −${diff.deletions}`;
    }
    const checks = lane.checks
      .map((check) => `${check.name} ${pick(STATUS_TEXT[check.status])}${check.required ? '' : optional}`)
      .join(zh ? '、' : ', ');
    return `✓ ${name}${separator}${size}${checks.length === 0 ? '' : `${separator}${checks}`}`;
  });
  return [head, ...lines].filter((line) => line.length > 0).join('\n');
}
