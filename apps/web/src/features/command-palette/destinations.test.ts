import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionInfo, TransportMethodName } from '../../lib/transport.ts';
import { canSwitchThreads, diagnosticChoices } from './destinations.ts';
import { rankByQuery } from './rank.ts';

const device: SessionInfo = {
  id: 'device', kind: 'device', deviceId: 'phone', scopes: ['env:read', 'thread:read', 'provider:read'],
  guestThreadId: null, createdAt: 0, lastActiveAt: 0, idleExpiresAt: 10, revokedAt: null,
};
const client = { supports: () => true, connectionState: 'online', session: device } as const;

it('FR-OPS-03 仅在当前连接同时支持列表与完整浏览时提供线程切换', () => {
  assert.ok(canSwitchThreads(client));
  assert.ok(canSwitchThreads({ supports: () => true }));
  for (const required of ['thread.get', 'thread.list', 'thread.history']) {
    assert.ok(!canSwitchThreads({ ...client, supports: (method: TransportMethodName) => method !== required }));
  }
  assert.ok(!canSwitchThreads({ ...client, session: { ...device, scopes: ['env:read'] } }));
});

it('FR-OPS-03 离线、访客和已撤销会话没有快捷入口', () => {
  const clients: Parameters<typeof canSwitchThreads>[0][] = [
    { ...client, connectionState: 'offline' }, { ...client, connectionState: 'reconnecting' },
    { ...client, session: { ...device, kind: 'guest', guestThreadId: 'one' } },
    { ...client, session: { ...device, revokedAt: 10 } },
  ];
  for (const source of clients) {
    assert.ok(!canSwitchThreads(source));
    assert.deepEqual(diagnosticChoices(source, 'zh-CN'), []);
  }
});

it('FR-OPS-03 诊断子区域同时依赖环境能力、对应方法与读权限', () => {
  const partial = { ...client, supports: (method: TransportMethodName) => method !== 'activity.list' };
  assert.deepEqual(diagnosticChoices(partial, 'en').map(x => x.id),
    ['diagnostics:stages', 'diagnostics:errors', 'diagnostics:usage', 'diagnostics:export']);
  assert.deepEqual(diagnosticChoices({ ...client, session: { ...device, scopes: ['env:read'] } }, 'en').map(x => x.id),
    ['diagnostics:stages', 'diagnostics:export']);
  assert.deepEqual(diagnosticChoices({ supports: method => method !== 'env.status' }, 'en'), []);
});

it('FR-OPS-03 中英文检索只生成诊断定位地址，不运行检查或导出', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const rows = diagnosticChoices(client, locale);
    for (const [key, section] of [['耗时', 'activity'], ['activity', 'activity'], ['费用', 'usage'], ['cost', 'usage'],
      ['导出', 'export'], ['errors', 'errors'], ['时钟', 'stages']]) {
      assert.equal(rankByQuery(rows, key!)[0]?.to, '/diagnostics?section=' + section);
    }
  }
});
