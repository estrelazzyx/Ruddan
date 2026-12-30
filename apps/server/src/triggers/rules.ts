import type { TriggerEdit, TriggerRule, TriggerStep, TriggerWhen } from '@marina/contracts';
import { computeDue, nextRun, parseCron, previousRun } from '@marina/trigger-core';
import { agentSpec } from '../managed.ts';
import type { Orchestrator } from '../orchestrator/index.ts';
import { invalid, optionalInt, optionalText, recordOf, textOf, type Params } from '../params.ts';

export function checked(raw: unknown, fields: string[]) {
  const p = recordOf(raw);
  if (Object.keys(p).some(key => !fields.includes(key))) invalid('包含不支持的任务设置。');
  return p;
}

export function editOf(p: Params): TriggerEdit {
  return { id: textOf(p, 'id'), expectedRevision: textOf(p, 'expectedRevision') };
}

function integer(p: Params, name: string, min: number, max: number) {
  return optionalInt(p, name, min, max) ?? invalid('请指定 ' + name + '。');
}

export function whenOf(input: unknown): TriggerWhen {
  const p = recordOf(input);
  const kind = textOf(p, 'kind');
  if (kind === 'webhook') {
    checked(p, ['kind', 'signed', 'ratePerMinute']);
    if (typeof p.signed !== 'boolean') invalid('请明确选择是否校验 Webhook 签名。');
    return { kind, signed: p.signed, ratePerMinute: integer(p, 'ratePerMinute', 1, 60) };
  }
  const misfire = textOf(p, 'misfire');
  if (misfire !== 'skip' && misfire !== 'catchUp' && misfire !== 'runOnce') invalid('请选择错过运行时的处理方式。');
  const maxCatchUp = integer(p, 'maxCatchUp', 1, 10);
  const fields = ['kind', 'misfire', 'maxCatchUp'];
  if (kind === 'interval') {
    checked(p, [...fields, 'minutes']);
    return { kind, minutes: integer(p, 'minutes', 1, 525600), misfire, maxCatchUp };
  }
  if (kind !== 'cron') invalid('不支持的触发方式。');
  checked(p, [...fields, 'expression', 'timeZone']);
  const expression = textOf(p, 'expression', 256).trim();
  const timeZone = textOf(p, 'timeZone', 80).trim();
  if (!timeZone || !expression) invalid('请填写五段 cron 表达式和时区。');
  return { kind, expression, timeZone, misfire, maxCatchUp };
}

export function ruleOf(core: Orchestrator, value: unknown): TriggerRule {
  const p = checked(value, ['name', 'projectId', 'environmentId', 'driverId', 'providerInstanceId', 'model', 'effort',
    'prompt', 'precheckTimeoutMs', 'when', 'steps']);
  const name = textOf(p, 'name', 64).trim();
  const prompt = textOf(p, 'prompt', 8000).trim();
  if (!name || /\p{Cc}/u.test(name) || !prompt) invalid('请填写任务名称和具体指令。');
  const rule: TriggerRule = {
    name, prompt, projectId: textOf(p, 'projectId', 4096), environmentId: textOf(p, 'environmentId'),
    driverId: textOf(p, 'driverId', 64), providerInstanceId: optionalText(p, 'providerInstanceId'),
    model: optionalText(p, 'model', 200), effort: optionalText(p, 'effort', 32),
    precheckTimeoutMs: integer(p, 'precheckTimeoutMs', 100, 60000),
    when: whenOf(p.when),
  };
  if (p.steps !== undefined) rule.steps = stepsOf(p.steps);
  checkTarget(core, rule);
  return rule;
}

function stepsOf(raw: unknown): TriggerStep[] {
  if (!Array.isArray(raw) || raw.length > 7) invalid('一个工作流最多八步，含首次运行。');
  return raw.map((value, index): TriggerStep => {
    const p = recordOf(value);
    const kind = textOf(p, 'kind');
    if (kind === 'verify') {
      checked(p, ['kind']);
      if (index && raw[index - 1]?.kind !== 'agent') invalid('项目验证要紧接智能体步骤。');
      return { kind };
    }
    if (kind !== 'agent' && kind !== 'approval') invalid('请选择智能体、项目验证或人工确认。');
    const prompt = textOf(p, 'prompt', kind === 'agent' ? 8000 : 500).trim();
    if (!prompt) invalid('请填写步骤说明。');
    if (kind === 'approval') {
      checked(p, ['kind', 'prompt']);
      return { kind, prompt };
    }
    checked(p, ['kind', 'prompt', 'driverId', 'providerInstanceId', 'model', 'effort']);
    return { kind, prompt, driverId: textOf(p, 'driverId', 64), providerInstanceId: optionalText(p, 'providerInstanceId'),
      model: optionalText(p, 'model', 200), effort: optionalText(p, 'effort', 32) };
  });
}

export function checkTarget(core: Orchestrator, rule: TriggerRule) {
  if (core.environment.id !== rule.environmentId) invalid('必须明确选择当前主机，不能自动改派。');
  if (!core.modules.projects.byRoot(rule.projectId) || core.modules.projects.realPath(rule.projectId) !== rule.projectId) {
    invalid('请从当前主机已打开的项目中选择。');
  }
  for (const step of rule.steps ?? []) if (step.kind === 'agent') agentSpec(core, step);
  return agentSpec(core, rule);
}

/** 只做预览。间隔从启用时起算，cron 严格晚于启用时刻。 */
export function preview(when: TriggerWhen, at: number, count = 3) {
  if (when.kind === 'webhook') return [];
  const times: number[] = [];
  try {
    for (let n = 0; n < count; n++) {
      const next = when.kind === 'interval' ? at + when.minutes * 60000
        : nextRun(when.expression, new Date(at), when.timeZone)?.getTime();
      if (next === undefined) break;
      times.push(next);
      at = next;
    }
  } catch { invalid('无法解析五段 cron 表达式或时区。'); }
  if (!times.length) invalid('五年内没有符合条件的执行时间。');
  return times;
}

/** 游标始终指向尚未处理的第一刻。只给内核最近上限加一个样本，避免长时间离线后重放最旧的任务。 */
export function due(id: string, rule: TriggerRule, nextAt: number, now: number) {
  const when = rule.when;
  if (when.kind === 'webhook' || nextAt > now) return { nextAt, runs: [] };
  const cap = when.misfire === 'catchUp' ? when.maxCatchUp : 1;
  let first = nextAt;
  let next: number | null;
  if (when.kind === 'interval') {
    const period = when.minutes * 60000;
    next = nextAt + (Math.floor((now - nextAt) / period) + 1) * period;
    first = Math.max(nextAt, next - (cap + 1) * period);
  } else {
    const spec = parseCron(when.expression);
    next = nextRun(spec, new Date(now), when.timeZone)?.getTime() ?? null;
    let cursor = now + 1;
    for (let i = 0; i <= cap; i++) {
      const prev = previousRun(spec, new Date(cursor), when.timeZone)?.getTime();
      if (prev === undefined || prev < nextAt) break;
      first = cursor = prev;
      if (first === nextAt) break;
    }
  }
  const { runs } = computeDue({
    id, prompt: rule.prompt, environmentId: rule.environmentId, startAt: first, graceMs: 59999,
    misfire: when.misfire, maxCatchUp: when.maxCatchUp,
    ...(when.kind === 'interval' ? { everyMs: when.minutes * 60000 } : { cron: when.expression, timeZone: when.timeZone }),
  }, null, now);
  return { nextAt: next, runs };
}
