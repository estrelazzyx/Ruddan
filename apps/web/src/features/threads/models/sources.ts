import type { ProviderCapabilities, ProviderChoice } from '@marina/contracts';
import { sameSource, type ModelSource } from './choice.ts';

export type PickerMode = 'create' | 'switch' | 'turn';

/** 新建和切换共用账号清单。终端只在明确选择终端会话时打开，不当成模型。 */
export function modelSources(
  adapters: readonly { id: string; capabilities: ProviderCapabilities }[],
  profiles: readonly ProviderChoice[],
  current: ModelSource,
  variant: PickerMode,
  en: boolean,
) {
  if (variant === 'turn') return [current];
  const sources: ModelSource[] = [];
  for (const { id, capabilities } of adapters) {
    if (capabilities.output !== 'structured') continue;
    if (variant === 'create' || ['codex', 'claude', 'opencode'].includes(id) ||
        (current.driverId === id && !current.instanceId)) {
      sources.push({ driverId: id, capabilities, instanceId: null, label: en ? 'Default' : '默认配置' });
    }
    for (const p of profiles) {
      if (p.driverId === id) sources.push({ driverId: id, capabilities, instanceId: p.id, label: p.label });
    }
  }
  return sources.sort((a, b) => Number(sameSource(b, current)) - Number(sameSource(a, current)));
}
