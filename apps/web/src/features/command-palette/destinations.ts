import type { Transport } from '../../lib/transport.ts';
import type { Locale } from '../../lib/i18n/index.ts';
import { diagnosticsMessages } from '../diagnostics/messages.ts';
import { sections } from '../diagnostics/sections.ts';

type Access = Pick<Transport, 'supports' | 'session' | 'connectionState'>;
function available(client: Access) {
  return (!client.connectionState || client.connectionState === 'online') &&
    client.session?.kind !== 'guest' && !client.session?.guestThreadId && client.session?.revokedAt == null;
}

export function canSwitchThreads(client: Access): boolean {
  return available(client) && (!client.session || client.session.scopes.includes('thread:read')) &&
    client.supports('thread.list') && client.supports('thread.get') && client.supports('thread.history');
}

export function diagnosticChoices(client: Access, locale: Locale) {
  if (!available(client) || !client.supports('env.status') || (client.session && !client.session.scopes.includes('env:read'))) return [];
  return sections.filter(row => client.supports(row.method) &&
    (!client.session || (row.section !== 'errors' && row.section !== 'activity') || client.session.scopes.includes('thread:read')) &&
    (!client.session || row.section !== 'usage' || client.session.scopes.includes('provider:read')))
    .map(row => ({
      id: 'diagnostics:' + row.section, label: diagnosticsMessages[locale][row.title],
      keywords: row.keywords, to: '/diagnostics?section=' + row.section,
    }));
}
