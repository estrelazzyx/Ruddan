/** FR-THR-11。按当前 app-server 的实验协议读取能力，不能只按程序名猜测。 */
import type { Policy } from './protocol.ts';

type Preset = { model: string | null; effort: string | null };
export type Presets = { plan: Preset; default: Preset };
type Sandbox = 'readOnly' | 'workspaceWrite' | 'dangerFullAccess';

export interface ModeOverride {
  collaborationMode: {
    mode: 'plan' | 'default';
    settings: { model: string; reasoning_effort: string | null; developer_instructions: null };
  };
  approvalPolicy: Policy['approvalPolicy'];
  sandboxPolicy: { type: Sandbox };
}

const object = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
const value = (v: unknown) => typeof v === 'string' && v.trim() ? v : null;

export function readPresets(result: unknown): Presets | null {
  const data = object(result)?.data;
  if (!Array.isArray(data)) return null;
  const available: Partial<Presets> = {};
  for (const row of data) {
    const preset = object(row);
    const mode = preset?.mode;
    if (!preset || (mode !== 'plan' && mode !== 'default')) continue;
    available[mode] = { model: value(preset.model), effort: value(preset.reasoning_effort) };
  }
  return available.plan && available.default ? { plan: available.plan, default: available.default } : null;
}

const sandbox: Record<Policy['sandbox'], Sandbox> = {
  'read-only': 'readOnly',
  'workspace-write': 'workspaceWrite',
  'danger-full-access': 'dangerFullAccess',
};

/** 默认指令由官方程序选择。只恢复线程创建时的权限，忽略预设中的任何额外指令和权限。 */
export function modeOverride(plan: boolean, preset: Preset, model: string | null, effort: string | null,
  policy: Policy): ModeOverride | null {
  const actual = value(model) ?? preset.model;
  if (!actual) return null;
  return {
    collaborationMode: {
      mode: plan ? 'plan' : 'default',
      settings: { model: actual, reasoning_effort: value(effort) ?? preset.effort, developer_instructions: null },
    },
    approvalPolicy: plan ? 'untrusted' : policy.approvalPolicy,
    sandboxPolicy: { type: plan ? 'readOnly' : sandbox[policy.sandbox] },
  };
}

/**
 * plan/delta 是预览。只使用官方程序完成的计划条目，按回合及条目标识去重。
 * 通知可能早于 turn/start 回执。收到本轮标识之前，两个回合的同名条目不能互相覆盖。
 */
export class ProposedPlan {
  private readonly seen = new Set<string>();
  private readonly waiting: { id: string; turn: string; text: string }[] = [];

  observe(method: string, params: unknown, active: string | null): string[] {
    const data = object(params);
    const snapshot = method === 'turn/completed' ? object(data?.turn) : null;
    const owner = value(snapshot?.id ?? data?.turnId);
    if (!owner || (active && owner !== active)) return [];
    const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [data?.item];
    const output: string[] = [];
    for (const entry of items) {
      const item = object(entry);
      const id = value(item?.id);
      const text = value(item?.text);
      if (item?.type !== 'plan' || !id || !text || this.seen.has(id)) continue;
      if (active === null) {
        if (this.waiting.length < 32) this.waiting.push({ id, turn: owner, text });
        continue;
      }
      this.seen.add(id);
      output.push(text);
    }
    return output;
  }

  bind(turn: string): string[] {
    const lines: string[] = [];
    for (const pending of this.waiting) {
      if (pending.turn !== turn || this.seen.has(pending.id)) continue;
      this.seen.add(pending.id);
      lines.push(pending.text);
    }
    this.waiting.length = 0;
    return lines;
  }
}
