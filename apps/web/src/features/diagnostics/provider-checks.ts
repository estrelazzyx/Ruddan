import type { Locale } from '../../lib/i18n/index.ts';
import type { ProviderFinding, Transport } from '../../lib/transport.ts';
import { canManagePaths } from '../settings/provider-path.ts';
import { diagnosticsMessages } from './messages.ts';

/** 自定义路径只允许在已连上的本机环境里管理。旧主机和远程会话只显示检查结果。 */
export function providerSettingsLink(client: Pick<Transport, 'kind' | 'connectionState' | 'session' | 'supports'>) {
  return canManagePaths(client, false) ? '/settings?section=providers' : null;
}

export function providerCheck(finding: ProviderFinding, locale: Locale) {
  const m = diagnosticsMessages[locale];
  switch (finding.status) {
    case 'found':
      return { tone: 'success', label: finding.customPath ? m.stateFoundCustom : m.stateFound, note: m.loginUnknown } as const;
    case 'overrideInvalid':
      return { tone: 'danger', label: m.stateOverrideInvalid, note: m.overrideInvalidFix } as const;
    case 'notOnServicePath':
      return { tone: 'warning', label: m.stateNotOnServicePath, note: m.notOnServicePathFix } as const;
    case 'notInstalled':
      return { tone: 'neutral', label: m.stateNotInstalled, note: null } as const;
  }
}
