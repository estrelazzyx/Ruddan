import type { LinkedHost } from '../inbox/linked-hosts.ts';
import type { Transport } from '../../lib/transport.ts';

// 主连接和接收方各自核对，不借另一条连接的权限。
export function canDispatch(client: Transport) {
  return client.kind === 'live' && client.session !== undefined &&
    (!client.session || client.session.kind === 'device' && client.session.revokedAt === null) &&
    client.supports('thread.create') && client.supports('thread.send') && client.supports('thread.get') &&
    client.supports('project.list') && client.supports('provider.adapters');
}

export function showDispatch(root: Transport, hosts: readonly LinkedHost[]) {
  return canDispatch(root) && hosts.some(h => h.dispatchSession &&
    h.state !== 'revoked' && h.state !== 'blocked' && (!h.transport.session ? h.state !== 'online' :
      h.transport.session.id === h.dispatchSession && h.transport.environmentId === h.id && canDispatch(h.transport)));
}
