import type { ProviderCapabilities, ProviderChoice } from '../../lib/transport.ts';
import { taskSources } from '../threads/delegation/tasks.ts';
import type { ModelSource } from '../threads/models/choice.ts';

/** 机器人和触发器都创建新的监督对话，不得把单回合切换当成启动模型支持。 */
export function managedChoices(
  adapters: readonly { id: string; capabilities: ProviderCapabilities }[],
  profiles: readonly ProviderChoice[], en: boolean,
): ModelSource[] {
  const first = adapters.find(a => a.capabilities.output === 'structured');
  if (!first) return [];
  return taskSources(adapters, profiles, {
    driverId: first.id, capabilities: first.capabilities, label: '', instanceId: null,
  }, en).map(s => ({
    ...s, label: s.instanceId ? s.label : (en ? 'Program default' : '沿用程序登录'),
    capabilities: { ...s.capabilities, supportsTurnModel: false },
  }));
}
