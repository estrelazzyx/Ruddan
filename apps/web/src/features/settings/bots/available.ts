import type { Transport } from '../../../lib/transport.ts';

export function canManageBots(client: Transport) {
  return client.kind === 'live' && client.session === null && client.connectionState === 'online' &&
    client.supports('im.list') && client.supports('im.save') && client.supports('im.remove') && client.supports('im.retry');
}
