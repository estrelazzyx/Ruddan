import type { Transport } from '../../../lib/transport.ts';

export function canManageTriggers(client: Transport) {
  return client.kind === 'live' && client.session === null && client.connectionState === 'online' &&
    client.supports('trigger.list') && client.supports('trigger.preview') && client.supports('trigger.save') &&
    client.supports('trigger.setEnabled') && client.supports('trigger.remove');
}
