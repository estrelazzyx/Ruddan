import { useSyncExternalStore } from 'react';
import { useTransport, useTransportSupports } from '../../../app/transport.tsx';
import { directoryFor, inactiveDirectory } from './directory.ts';

export function useThreadDirectory(enabled = true, archived = false) {
  const client = useTransport();
  const supported = useTransportSupports('thread.list');
  const session = client.session;
  const allowed = enabled && session?.kind !== 'guest' && !session?.guestThreadId && session?.revokedAt == null &&
    (!session || session.scopes.includes('thread:read')) && supported;
  const directory = allowed ? directoryFor(client, archived) : inactiveDirectory;
  const snapshot = useSyncExternalStore(directory.subscribe, directory.read);
  return { ...snapshot, reload: directory.reload };
}
