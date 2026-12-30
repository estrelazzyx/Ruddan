import { useEffect, useState } from 'react';
import { useActiveSection } from '../../../app/shell/SectionNav.tsx';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useTransportCall } from '../../threads/shared/hooks.ts';
import { modelSources } from '../../threads/models/sources.ts';
import { acceptsDefault, defaultDriver, emptyDefaults, readChatDefaults,
  saveChatDefaults, type NewChatDefaults } from '../../threads/models/defaults.ts';

// 同一设备、同一环境只有一个新建默认值。不会改写已经打开的对话或正在编辑的表单。
export function useModelPreferences(storage: string | null, page: 'chat' | 'providers') {
  const transport = useTransport();
  const en = useLocale() === 'en';
  const currentPage = useActiveSection();
  const enabled = !!storage && (!currentPage || currentPage === page) &&
    transport.supports('provider.adapters') && transport.supports('thread.create');
  const [defaults, set] = useState(() => readChatDefaults(storage));
  const [memory, setMemory] = useState(false);
  const agents = useTransportCall('provider.adapters', {}, [storage], enabled);
  const profiles = useTransportCall('provider.instances', {}, [storage], enabled && transport.supports('provider.instances'));
  useEffect(() => {
    if (!enabled) return;
    const read = () => set(readChatDefaults(storage));
    const crossTab = (e: StorageEvent) => { if (!e.key || e.key === storage) read(); };
    read();
    window.addEventListener('storage', crossTab);
    window.addEventListener('ruddan-default-model', read);
    return () => {
      window.removeEventListener('storage', crossTab);
      window.removeEventListener('ruddan-default-model', read);
    };
  }, [storage, enabled]);

  const save = (patch: Partial<NewChatDefaults>) => {
    if (!storage || !enabled) return;
    const next = { ...readChatDefaults(storage), ...patch };
    setMemory(!saveChatDefaults(storage, next));
    set(next);
    window.dispatchEvent(new Event('ruddan-default-model'));
  };
  const rows = agents.data?.adapters.filter(a => a.capabilities.output === 'structured') ?? [];
  const choices = profiles.data?.instances ?? [];
  const { choice, mode } = defaults;
  const row = rows.find(a => a.id === choice?.driverId);
  const source = row ?? rows.find(a => a.id === defaultDriver(rows));
  const account = choices.find(p => p.id === choice?.instanceId && p.driverId === choice.driverId);
  const unavailable = !!choice && (!acceptsDefault(choice, row?.capabilities) || (!!choice.instanceId && !account));
  const busy = agents.loading || profiles.loading;
  const current = source && { driverId: source.id, instanceId: account?.id ?? null, capabilities: source.capabilities,
    label: account?.label ?? (en ? 'Default' : '默认配置') };
  const sources = current ? modelSources(rows, choices, current, 'create', en) : [];
  const failed = agents.error || profiles.error;
  const refresh = () => { agents.reload(); profiles.reload(); };
  return { current, sources, enabled, choices, rows, memory, busy, refresh, failed, account, choice,
    unavailable, mode, save, clear: () => save(emptyDefaults) };
}