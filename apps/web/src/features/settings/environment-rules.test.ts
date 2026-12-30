import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DEFAULT_ENVIRONMENT_SETTINGS } from '@marina/contracts';
import type { LiveTransport } from '../../lib/live-transport.ts';
import { TransportError, type SessionInfo, type TransportEvent } from '../../lib/transport.ts';
import type { LinkedHost } from '../inbox/linked-hosts.ts';
import { ruleTargets, reviewRules, ruleChange, type RuleRow, type Change } from './environment-rules.ts';

function device(id: string) {
  const events = new Set<(event: TransportEvent) => void>();
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  const pending = { promise, resolve };
  const session: SessionInfo = { kind: 'device', id, deviceId: id, scopes: ['env:read', 'settings:write'], revokedAt: null,
    createdAt: 1, lastActiveAt: 1, idleExpiresAt: 100, guestThreadId: null };
  const state = {
    settings: structuredClone(DEFAULT_ENVIRONMENT_SETTINGS),
    reads: 0, writes: [] as unknown[], conditions: [] as unknown[], delay: 0, allow: true, updateError: '', mismatch: false, legacy: false,
  };
  const client = {
    kind: 'live' as const, environmentId: id, session, connectionState: 'online' as const,
    connect() {}, close() {}, dispose() {}, supportsTerminal: () => false,
    supports: (method: string) => method !== 'settings.update' || state.allow,
    subscribe(listener: (event: TransportEvent) => void) { events.add(listener); return () => { events.delete(listener); }; },
    call: (async (method: string, params: { patch?: unknown; expectedRule?: unknown }) => {
      if (method === 'settings.get') {
        if (++state.reads === state.delay) await pending.promise;
      } else {
        assert.equal(method, 'settings.update');
        state.writes.push(params.patch);
        state.conditions.push(params.expectedRule);
        if (state.updateError === 'lost') throw new TransportError('outcome_unknown', '未收到回执');
        if (state.updateError === 'reject') throw new TransportError('permission_denied', '拒绝');
        if (!state.mismatch) Object.assign(state.settings, params.patch);
      }
      return { settings: state.settings, ...(!state.legacy && { canCheckRule: true }) };
    }) as LiveTransport['call'],
  };
  return { client, state, events, pending };
}

const idle: Change = { key: 'idleReclaimMs', value: 300_000 };

function setup() {
  const a = device('a');
  const b = device('b');
  const host: LinkedHost = { name: 'B', id: 'b', url: 'wss://host-b.local/rpc', state: 'online', noticeKey: 'fake',
    temporary: false, transport: b.client };
  const records = { hosts: [host], loading: false, storageFailed: false };
  const listeners = new Set<() => void>();
  const directory = {
    primary: 'wss://host-a.local/rpc', rootId: 'a', getSnapshot: () => records,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const targets = (env: string) => ruleTargets(directory, a.client, env);
  let rows: RuleRow[] = [];
  const plan = (env = 'all', change = idle) => reviewRules(directory, targets(env), change, items => { rows = items; });
  return { a, b, records, listeners, targets, plan, rows: () => rows, statuses: () => rows.map(row => row.status) };
}

it('FR-OPS-02 严格限制可选规则、时长和开关，空值与其他设置不能变成补丁', () => {
  for (const key of ['keepAwake', 'networkAccess', 'defaultMode', 'worktreeCleanup', 'keepDays', 'telemetry',
    'notifications', 'theme', 'provider', 'installation', '']) {
    for (const input of ['on', 'never', '5']) assert.equal(ruleChange(key, input), null);
  }
  for (const input of ['', 'on', 'NaN', '005', '0', '-5', '14', '0.1', '121']) assert.equal(ruleChange('idleReclaimMs', input), null);
  assert.equal(ruleChange('newThreadsUseWorktree', ''), null);
  assert.deepEqual(ruleChange('idleReclaimMs', '5'), idle);
  assert.deepEqual(ruleChange('idleReclaimMs', 'never'), { key: 'idleReclaimMs', value: null });
  assert.deepEqual(ruleChange('newThreadsUseWorktree', 'off'), { key: 'newThreadsUseWorktree', value: false });
});

it('FR-OPS-01 无效目标不读主机，连接身份不同、已撤销、失去写权的环境不参与', async () => {
  const { a, b, plan, targets, statuses } = setup();
  for (const id of ['', ' ', 'other']) assert.deepEqual(targets(id), []);
  b.client.session.revokedAt = 2;
  assert.equal(targets('b')[0]?.availability(), 'unavailable');
  b.client.session.revokedAt = null;
  b.client.environmentId = 'wrong';
  assert.equal(targets('b')[0]?.availability(), 'unavailable');
  b.client.environmentId = 'b';
  b.state.allow = false;
  const review = plan('b');
  await review.preview;
  await review.confirm();
  assert.deepEqual(statuses(), ['readOnly']);
  assert.deepEqual([a.state.reads, b.state.reads, a.state.writes, b.state.writes], [0, 0, [], []]);
  review.close();
});

it('FR-OPS-02 只改已选主机的一项，确认两次只发一次，清理订阅', async () => {
  const { a, b, plan, rows, statuses, listeners } = setup();
  const review = plan('b', ruleChange('newThreadsUseWorktree', 'on')!);
  await review.preview;
  assert.equal(rows()[0]?.value, false);
  assert.deepEqual(b.state.writes, []);
  await Promise.all([review.confirm(), review.confirm()]);
  assert.deepEqual(statuses(), ['applied']);
  assert.equal(rows()[0]?.value, true);
  assert.deepEqual(b.state.writes, [{ newThreadsUseWorktree: true }]);
  assert.deepEqual(b.state.conditions, [{ newThreadsUseWorktree: false }]);
  assert.equal(a.state.reads, 0);
  review.close();
  assert.deepEqual([a.events.size, b.events.size, listeners.size], [0, 0, 0]);
});

it('FR-OPS-02 预览值相同或其他窗口改过的项目跳过，保留实际值', async () => {
  const { a, b, plan, rows, statuses } = setup();
  Object.assign(a.state.settings, { idleReclaimMs: idle.value });
  const review = plan();
  await review.preview;
  assert.deepEqual(statuses(), ['unchanged', 'ready']);
  Object.assign(b.state.settings, { idleReclaimMs: null });
  await review.confirm();
  assert.deepEqual(statuses(), ['unchanged', 'changed']);
  assert.deepEqual(rows().map(row => row.value), [idle.value, null]);
  assert.deepEqual([a.state.writes, b.state.writes], [[], []]);
  review.close();
});

it('FR-OPS-02 核对期间断线后立即重连，或原地址重新配对，旧确认均失效', async () => {
  const { a, b, records, plan, statuses, listeners } = setup();
  const review = plan();
  await review.preview;
  for (const event of a.events) {
    event({ type: 'connection.health', state: 'offline', detail: null });
    event({ type: 'connection.health', state: 'online', detail: null });
  }
  const fresh = device('b');
  records.hosts = [{ ...records.hosts[0]!, transport: fresh.client }];
  for (const notify of listeners) notify();
  await review.confirm();
  assert.deepEqual(statuses(), ['unavailable', 'unavailable']);
  assert.deepEqual([a.state.writes, b.state.writes, fresh.state.writes], [[], [], []]);
  review.close();
});

it('FR-OPS-02 核对时已相同的主机后来被改过，不覆盖也不显示过期生效值', async () => {
  const { a, b, plan, rows, statuses } = setup();
  Object.assign(b.state.settings, { idleReclaimMs: idle.value });
  const review = plan();
  await review.preview;
  assert.deepEqual(statuses(), ['ready', 'unchanged']);
  Object.assign(b.state.settings, { idleReclaimMs: 7_200_000 });
  await review.confirm();
  assert.deepEqual(statuses(), ['applied', 'changed']);
  assert.deepEqual([a.state.writes, b.state.writes], [[{ idleReclaimMs: idle.value }], []]);
  assert.equal(rows()[1]?.value, 7_200_000);
  review.close();
});

for (const scenario of ['cancel', 'leave', 'scope', 'session', 'offline']) {
  it('FR-OPS-02 延迟读取期间不沿用旧确认 · ' + scenario, async () => {
    const { a, b, plan, statuses } = setup();
    b.state.delay = scenario === 'cancel' ? 1 : 2;
    const review = plan('b');
    if (scenario !== 'cancel') await review.preview;
    const applying = review.confirm();
    if (scenario === 'cancel' || scenario === 'leave') review.close();
    if (scenario === 'scope') b.state.allow = false;
    if (scenario === 'session') b.client.session.id = 'new';
    if (scenario === 'offline') for (const fn of b.events) fn({ type: 'connection.health', state: 'offline', detail: null });
    b.pending.resolve();
    await Promise.all([applying, review.preview]);
    if (scenario === 'scope') assert.deepEqual(statuses(), ['readOnly']);
    if (scenario === 'session' || scenario === 'offline') assert.deepEqual(statuses(), ['unavailable']);
    assert.deepEqual([a.state.writes, b.state.writes], [[], []]);
    review.close();
  });
}

it('FR-OPS-02 部分成功、回执丢失、主机拒绝和结果不一致分开报告，不自动重复提交', async () => {
  for (const [error, expected] of [['lost', 'unconfirmed'], ['reject', 'rejected'], ['mismatch', 'different']] as const) {
    const { a, b, rows, plan, statuses } = setup();
    b.state.updateError = error;
    b.state.mismatch = error === 'mismatch';
    const review = plan();
    await review.preview;
    await review.confirm();
    assert.deepEqual(statuses(), ['applied', expected]);
    assert.equal(rows()[0]?.value, idle.value);
    assert.equal(rows()[1]?.value, error === 'lost' ? undefined : 1_800_000);
    await review.confirm();
    assert.deepEqual([a.state.writes.length, b.state.writes.length], [1, 1]);
    review.close();
  }
});

it('FR-OPS-02 旧主机只能查看，不会忽略更新条件后覆盖别人改过的值', async () => {
  const { a, b, plan, statuses } = setup();
  b.state.legacy = true;
  const review = plan();
  await review.preview;
  assert.deepEqual(statuses(), ['ready', 'unsupported']);
  a.state.legacy = true;
  await review.confirm();
  assert.deepEqual(statuses(), ['unsupported', 'unsupported']);
  assert.deepEqual([a.state.writes, b.state.writes], [[], []]);
});
