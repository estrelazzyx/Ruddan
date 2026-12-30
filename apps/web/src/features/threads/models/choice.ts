import type { ProviderCapabilities, ThreadSummary } from '@marina/contracts';

export interface ModelChoice {
  driverId: string;
  instanceId: string | null;
  model: string | null;
  effort?: string;
}

export interface ModelSource extends Pick<ModelChoice, 'driverId' | 'instanceId'> {
  capabilities: ProviderCapabilities;
  label: string;
}

const drivers = new Map(Object.entries({ claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode 2', acp: 'ACP' }));
const levels = new Map(Object.entries({
  minimal: ['极低', 'Minimal'], low: ['低', 'Low'], medium: ['中', 'Medium'], high: ['高', 'High'],
  xhigh: ['超高', 'Extra high'], max: ['最高', 'Max'], ultra: ['极致', 'Ultra'], persistent: ['持续', 'Persistent'],
}));

export function effortName(value: string, en: boolean, driverId?: string): string {
  // Codex 的 Max 上方还可能有 Ultra 和 Persistent。
  if (value === 'max' && driverId !== 'claude') return 'Max';
  return levels.get(value)?.[en ? 1 : 0] ?? value;
}

export function driverName(driver: string, en: boolean): string {
  if (driver === 'pty') return en ? 'Terminal' : '终端';
  return drivers.get(driver) ?? driver;
}

export function isClaudeAlias(id: string): boolean {
  return /^(opus|sonnet|haiku|fable)$/.test(id);
}

export function modelName(id: string): string {
  if (/^gpt-\d+(\.\d+)?(-[a-z0-9]+)*$/i.test(id)) {
    const [name, version, ...tags] = id.split('-');
    return [name!.toUpperCase() + '-' + version, ...tags.map(tag => tag[0]!.toUpperCase() + tag.slice(1))].join(' ');
  }
  const version = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/.exec(id);
  if (version || isClaudeAlias(id)) {
    const family = version?.[1] ?? id;
    const number = version ? ' ' + [version[2], version[3]].filter(Boolean).join('.') : '';
    return 'Claude ' + family.charAt(0).toUpperCase() + family.slice(1) + number + (version?.[4] ? ' · ' + version[4] : '');
  }
  return id;
}

export function fromThread(thread: ThreadSummary): ModelChoice {
  return { driverId: thread.driverId, instanceId: thread.provider.instanceId, model: thread.model, effort: thread.effort };
}

export function sameSource(left: Pick<ModelChoice, 'driverId' | 'instanceId'>, right: Pick<ModelChoice, 'driverId' | 'instanceId'>): boolean {
  return left.driverId === right.driverId && left.instanceId === right.instanceId;
}

/** 改身份、显式回到默认模型或不能逐回合改模型时，必须先走切换预览。 */
export function changeKind(current: ModelChoice, next: ModelChoice, caps: ProviderCapabilities): 'same' | 'turn' | 'preview' {
  if (!sameSource(current, next)) return 'preview';
  if (current.model === next.model && current.effort === next.effort) return 'same';
  if (current.model !== next.model && (!next.model || !caps.supportsTurnModel)) return 'preview';
  if (next.effort && !caps.supportsTurnEffort) return 'preview';
  return 'turn';
}
