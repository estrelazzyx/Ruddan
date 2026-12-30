import { randomUUID } from 'node:crypto';
import type { BrowserPush } from '@marina/contracts';
import { createBrowserKeys, createFakePushService, decryptAsBrowser, MAILTO } from '../../../packages/notify-webpush/src/testing.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { createApp } from '../src/app.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

export async function notificationFixture() {
  const tmp = scratch('notifications');
  const cwd = makeRepo(tmp.dir, 'repo');
  const service = createFakePushService();
  const secrets = new Map<string, string>();
  const vault = {
    async get(id: string) { return secrets.get(id)!; },
    async save(id: string, raw: string) { secrets.set(id, raw); },
    async remove(id: string) { secrets.delete(id); },
  };
  const fake = new FakeAdapter();
  const boot = async () => {
    const app = createApp({ dataDir: tmp.dir, knownBinaries: [], adapters: new Map([['fake', fake]]),
      remoteBind: '127.0.0.1', remotePort: 0, pushServices: { vault, fetch: service.fetch } });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc' });
    return { app, client, url, close: async () => { client.dispose(); await app.close(); } };
  };
  let server = await boot();
  const host = await server.client.call('push.configure', { subject: MAILTO });
  const browser = await createBrowserKeys();
  const sub = (tag: string): BrowserPush => ({ keys: browser.keys, applicationServerKey: host.applicationServerKey!,
    endpoint: 'https://fcm.googleapis.com/fcm/send/test-' + tag });
  const subscribe = (tag: string) => server.client.call('push.subscribe', sub(tag));
  const status = (id: string) => server.client.call('push.status', { id });
  const create = async (title = '示例工程') => (await server.client.call('thread.create',
    { title, cwd, command: [process.execPath], driverId: 'fake' })).thread.id;
  const send = async (threadId: string, text: string) => {
    await server.client.call('thread.send', { threadId, text, clientMessageId: randomUUID() });
    await waitFor(() => ['idle', 'waiting', 'failed'].includes(server.app.orchestrator.getThread(threadId)!.status), '模拟回复');
  };
  const content = async (index: number) => {
    const bytes = await decryptAsBrowser(service.request(index).body, browser);
    return JSON.parse(Buffer.from(bytes.subarray(0, -1)).toString());
  };
  const prefs = async (changes: Partial<ReturnType<typeof server.app.settings.get>['notifications']>) => {
    await server.client.call('settings.update', { patch: { notifications: { ...server.app.settings.get().notifications, ...changes } } });
  };
  return { cwd, service, vault, secrets, fake, browser, sub, subscribe, status, create, send, content, prefs,
    get app() { return server.app; }, get client() { return server.client; }, get url() { return server.url; },
    get notices() { return server.app.ctx.notifications; },
    async restart() { await server.close(); server = await boot(); },
    async close() { await server.close(); tmp.cleanup(); } };
}
