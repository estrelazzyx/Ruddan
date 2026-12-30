import assert from 'node:assert/strict';
import { it } from 'node:test';
import { awaitingProvider, providerWait } from '@marina/contracts';
import type { SessionInfo } from '../../lib/transport.ts';
import { canManageInstances, instanceDraft, parseDraft } from './provider-instance.ts';

it('FR-PRV-10 只有已连接、方法齐备的本机客户端可编辑实例', () => {
  const host = { kind: 'live', session: null, connectionState: 'online', supports: () => true } as const;
  assert.ok(canManageInstances(host, false));
  assert.ok(!canManageInstances(host, true));
  assert.ok(!canManageInstances({ ...host, kind: 'demo' }, false));
  assert.ok(!canManageInstances({ ...host, connectionState: 'offline' }, false));
  assert.ok(!canManageInstances({ ...host, session: {} as SessionInfo }, false));
  for (const missing of ['instanceSettings', 'saveInstance', 'removeInstance', 'probeInstance']) {
    assert.ok(!canManageInstances({ ...host, supports: name => name !== 'provider.' + missing }, false));
  }
});

it('FR-PRV-10 实例输入保留路径空格、等号、参数边界和空变量值，不按 shell 展开', () => {
  const draft = { ...instanceDraft(), label: ' 业务 ', args: '--label\r\n北京 一组\r\n',
    program: '/Applications/Agent app/bin/agent', env: 'GROUP= work \r\nEMPTY=\r\nLABEL=a=b\nDOLLAR=$HOME' };
  const parsed = parseDraft(draft);
  assert.ok(parsed.ok);
  const config = parsed.config;
  assert.deepEqual(config, { driverId: 'codex', label: '业务', dataDir: null, program: draft.program, maxConcurrentTurns: 1,
    args: ['--label', '北京 一组'], env: { GROUP: ' work ', EMPTY: '', LABEL: 'a=b', DOLLAR: '$HOME' } });
  const row = { ...config, dataDir: '/home/office', id: 'a', referenced: true, updatedAt: 1 };
  assert.deepEqual(parseDraft(instanceDraft(row)), { ok: true, config: { ...config, dataDir: row.dataDir } });
});

it('FR-PRV-16 重复变量、疑似凭据及无效并发参数在表单提交前拦截', () => {
  const draft = { ...instanceDraft(), label: '账号' };
  for (const change of [
    { env: 'X=A\nX=B' }, { env: '__proto__=a' }, { env: 'NO_VALUE' }, { env: 'API_TOKEN=example' },
    { args: '--api-key\nexample' }, { args: '--password=example' }, { env: 'URL=https://example:fake@example.invalid' },
    { limit: '1.5' }, { limit: '0' }, { limit: '65' }, { program: 'codex --version' }, { label: ' ' },
  ]) assert.ok(!parseDraft({ ...draft, ...change }).ok);
});

it('FR-PRV-17 排位解析拒绝无效或越界时间，只允许在发送之前取消等待', () => {
  const thread = { status: 'running', statusReason: 'provider:capacity:1:3', provider: { instanceId: 'a' } };
  assert.ok(awaitingProvider(thread));
  assert.ok(!awaitingProvider({ ...thread, statusReason: 'turn:submitted' }));
  assert.ok(!awaitingProvider({ ...thread, provider: { instanceId: null } }));
  assert.deepEqual(providerWait(thread.statusReason), { kind: 'capacity', position: 1, limit: 3 });
  assert.deepEqual(providerWait('provider:rateLimited:2:30000'), { kind: 'rateLimited', position: 2, resetAt: 30000 });
  for (const reason of [null, 'provider:rateLimited:1:9000000000000000', 'provider:capacity:0:3', 'other:capacity:1:1']) {
    assert.equal(providerWait(reason), null);
  }
});
