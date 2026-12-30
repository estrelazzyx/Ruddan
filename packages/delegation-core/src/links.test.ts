import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EnvironmentLinks, OfflineDispatcher, pickHost } from './links.ts';
import type { EnvironmentInfo } from './links.ts';
import type { PermissionMode } from './mode.ts';

test('FR-ENV-08 环境链接：在另一个环境里工作，权限不得超过链接级别', () => {
  const links = new EnvironmentLinks();
  assert.equal(links.has('a', 'b'), false);
  assert.equal(links.ceiling('a', 'b', 'auto'), null);
  links.link({ id: 'l1', from: 'a', to: 'b', level: 'supervised' });
  links.link({ id: 'l2', from: 'a', to: 'b', level: 'fullAccess' });
  // 两条链接并存时取最严的。
  assert.equal(links.level('a', 'b'), 'supervised');
  // 链接是单向的。
  assert.equal(links.level('b', 'a'), null);
  assert.equal(links.ceiling('a', 'b', 'fullAccess'), 'supervised');
  assert.equal(links.ceiling('a', 'b', 'supervised'), 'supervised');
  // 线程模式比链接更严时，以线程为准。
  links.link({ id: 'l3', from: 'a', to: 'c', level: 'fullAccess' });
  assert.equal(links.ceiling('a', 'c', 'autoAcceptEdits'), 'autoAcceptEdits');
  assert.equal(links.ceiling('a', 'c', 'fullAccess'), 'fullAccess');
  assert.equal(links.ceiling('a', 'd', 'auto'), null);
  assert.equal(links.unlink('l2'), true);
  assert.equal(links.unlink('l2'), false);
  assert.equal(links.level('a', 'b'), 'supervised');
  assert.throws(() => links.link({ from: 'a', to: 'b', level: 'yolo' as PermissionMode }), TypeError);
});

const ENVIRONMENTS: readonly EnvironmentInfo[] = [
  { id: 'mac', online: true, projects: ['shop'], load: 3 },
  { id: 'box', online: false, projects: ['shop'], load: 0 },
  { id: 'laptop', online: true, projects: ['shop'], load: 1 },
  { id: 'ci', online: true, projects: ['other'], load: 0 },
];

test('FR-ENV-09 多个环境都有同一个项目时，按偏好选主机，跳过离线的', () => {
  // 偏好里排第一的 box 离线，退到下一个命中的。
  assert.equal(pickHost({ projectId: 'shop', preference: ['box', 'laptop'], environments: ENVIRONMENTS }), 'laptop');
  assert.equal(pickHost({ projectId: 'shop', preference: ['mac'], environments: ENVIRONMENTS }), 'mac');
  // 没有命中偏好的，选负载最低的。
  assert.equal(pickHost({ projectId: 'shop', preference: [], environments: ENVIRONMENTS }), 'laptop');
  assert.equal(pickHost({ projectId: 'other', preference: ['mac'], environments: ENVIRONMENTS }), 'ci');
  // 没有这个项目，或者有的环境都离线，就不选。
  assert.equal(pickHost({ projectId: 'nope', preference: ['mac'], environments: ENVIRONMENTS }), null);
  assert.equal(
    pickHost({ projectId: 'shop', preference: ['box'], environments: ENVIRONMENTS.filter((item) => !item.online) }),
    null,
  );
});

test('FR-ORG-15 向离线主机派活：即时回复、给出备选、恢复在线后按先后顺序补发', () => {
  const online = new Set(['mac']);
  const dispatcher = new OfflineDispatcher({ isOnline: (id) => online.has(id), alternativesFor: () => [...online] });

  const sent = dispatcher.dispatch({ id: 'r1', environmentId: 'mac', projectId: 'shop', prompt: '跑测试' });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(dispatcher.queued('mac'), []);

  const queued = dispatcher.dispatch({ id: 'r2', environmentId: 'box', projectId: 'shop', prompt: '跑测试' });
  assert.equal(queued.status, 'queued');
  if (queued.status === 'queued') {
    // 不静默排队：立刻说明原因。
    assert.equal(queued.reply.zh, '该环境离线，任务已排队');
    assert.match(queued.reply.en, /offline/);
    assert.deepEqual(queued.alternatives, ['mac']);
  }
  dispatcher.dispatch({ id: 'r3', environmentId: 'box', projectId: 'shop', prompt: '再跑一次' });
  assert.deepEqual(
    dispatcher.queued('box').map((request) => request.id),
    ['r2', 'r3'],
  );

  // 恢复在线之前不会自己发出去；恢复之后按先后顺序交出来，且只交一次。
  assert.deepEqual(dispatcher.release('mac'), []);
  online.add('box');
  assert.deepEqual(
    dispatcher.release('box').map((request) => request.id),
    ['r2', 'r3'],
  );
  assert.deepEqual(dispatcher.release('box'), []);
  assert.equal(dispatcher.queued('box').length, 0);

  // 排队的活可以取消。
  dispatcher.dispatch({ id: 'r4', environmentId: 'retired', projectId: 'shop', prompt: 'x' });
  assert.equal(dispatcher.queued('retired').length, 1);
  assert.equal(dispatcher.cancel('r4'), true);
  assert.equal(dispatcher.cancel('r4'), false);
  assert.equal(dispatcher.queued('retired').length, 0);
});
