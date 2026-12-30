// FR-ORG-15。只读、撤销及重新配对不能借用另一条连接的权限。
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transport, TransportMethodName } from '../../lib/transport.ts';
import type { LinkedHost } from '../inbox/linked-hosts.ts';
import { canDispatch, showDispatch } from './access.ts';
import { ownerKey, targets, type AddressBook } from './targets.ts';

function link(environmentId: string, id: string) {
  const blocked = new Set<TransportMethodName>();
  return {
    kind: 'live', environmentId, connectionState: 'online', blocked,
    session: { id, kind: 'device', revokedAt: null as number | null },
    supports: (method: TransportMethodName) => !blocked.has(method),
  };
}
const transport = (client: ReturnType<typeof link>) => client as unknown as Transport;

function fixture() {
  const root = link('A', 'access-a');
  const paired = link('B', 'access-b');
  const host: LinkedHost = { id: 'B', name: 'Receiver', url: 'https://b.example', temporary: false,
    transport: transport(paired) as LinkedHost['transport'], noticeKey: 'notice', state: 'online',
    dispatchSession: paired.session.id };
  const snapshot = { hosts: [host], loading: false, storageFailed: false };
  const directory: AddressBook = { primary: 'https://a.example', rootId: 'A', getSnapshot: () => snapshot };
  return { root, paired, directory, host, snapshot,
    list: () => targets(directory, transport(root), 'This computer') };
}

test('只读、仅可答复和单对话访客均不可派活，不能借用附加环境的操作权', () => {
  const { root, directory, list, host } = fixture();
  assert.equal(showDispatch(transport(root), [host]), true);
  for (const missing of ['thread.create', 'thread.send', 'thread.get', 'project.list', 'provider.adapters'] as const) {
    root.blocked.add(missing);
    assert.equal(ownerKey(directory, transport(root)), null);
    assert.equal(showDispatch(transport(root), [host]), false);
    assert.equal(list().length, 0);
    root.blocked.delete(missing);
  }
  root.session.kind = 'guest';
  assert.equal(canDispatch(transport(root)), false);
  root.session.kind = 'device';
  root.session.revokedAt = 100;
  assert.equal(list().length, 0);
});

test('主机和远程设备各有队列，主机未确认或会话改变时旧引用停止有效', () => {
  const { root, directory, list } = fixture();
  const remote = ownerKey(directory, transport(root));
  const local = ownerKey(directory, { ...transport(root), session: null });
  assert.ok(local && remote && local !== remote);
  const before = list();
  root.session.id = 'new-owner';
  assert.ok(before.every(target => target.status() === 'unavailable'));
  assert.notEqual(ownerKey(directory, transport(root)), remote);
  root.environmentId = 'C';
  assert.equal(ownerKey(directory, transport(root)), null);
});

test('配对主机无权限时不能显示写入口，身份、作用域和环境必须同时一致', () => {
  const { root, paired, host, list } = fixture();
  const b = list()[1]!;
  assert.equal(b.status(), 'online');
  paired.blocked.add('thread.send');
  assert.equal(b.status(), 'unavailable');
  assert.equal(showDispatch(transport(root), [host]), false);
  assert.equal(list().length, 1);
  paired.blocked.clear();
  paired.environmentId = 'C';
  assert.equal(b.status(), 'unavailable');
  paired.environmentId = 'B';
  paired.session.id = 'other';
  assert.equal(b.status(), 'unavailable');
  delete host.dispatchSession;
  assert.equal(showDispatch(transport(root), [host]), false);
  assert.equal(list().length, 1);
});

test('握手前只允许已保存且曾有发送权的目标本机排队，不能访问目录或调用写操作', () => {
  const { host, list } = fixture();
  host.transport = { ...host.transport, session: null } as LinkedHost['transport'];
  host.state = 'connecting';
  assert.equal(list().length, 1);
  host.state = 'offline';
  assert.equal(list()[1]?.status(), 'offline');
  host.state = 'online';
  assert.equal(list().length, 1);
});

test('主页面失联时仅把主连接标记为离线，另一台需有独立有效授权', () => {
  const { root, paired, host, list } = fixture();
  root.connectionState = 'reconnecting';
  assert.deepEqual(list().map(t => t.status()), ['offline', 'online']);
  paired.connectionState = 'offline';
  assert.deepEqual(list().map(t => t.status()), ['offline', 'offline']);
  host.state = 'revoked';
  assert.deepEqual(list().map(t => t.status()), ['offline']);
});

test('旧窗口中的来源在撤销、移除和重配后均不可用，恢复同名环境不恢复旧目标', () => {
  const { host, list, snapshot } = fixture();
  const b = list()[1]!;
  for (const state of ['revoked', 'blocked'] as const) {
    host.state = state;
    assert.equal(b.status(), 'unavailable');
  }
  snapshot.hosts = [];
  assert.equal(b.status(), 'unavailable');
  snapshot.hosts = [{ ...host, state: 'online', dispatchSession: 'new-session',
    transport: transport(link('B', 'new-session')) as LinkedHost['transport'] }];
  assert.equal(b.status(), 'unavailable');
  assert.notEqual(list()[1]!.key, b.key);
});
