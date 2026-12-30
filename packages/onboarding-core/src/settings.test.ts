import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_SETTING_SPECS,
  Settings,
  SettingsError,
  SettingsRegistry,
  createMemoryDeviceStore,
  createMemoryEnvironments,
} from './settings.ts';

function setup(ids: readonly string[] = ['mac', 'box']) {
  const device = createMemoryDeviceStore();
  const environments = createMemoryEnvironments(ids);
  const settings = new Settings({ registry: new SettingsRegistry(DEFAULT_SETTING_SPECS), device, environments });
  return { settings, device, environments };
}

async function outcomeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'none';
  } catch (error) {
    return error instanceof SettingsError ? error.code : `other:${String(error)}`;
  }
}

test('FR-OPS-01 每个设置键静态声明作用域；重复声明报错', () => {
  const registry = new SettingsRegistry(DEFAULT_SETTING_SPECS);
  assert.equal(registry.scopeOf('appearance.theme'), 'device');
  assert.equal(registry.scopeOf('shortcuts.palette'), 'device');
  assert.equal(registry.scopeOf('notifications.desktop'), 'device');
  assert.equal(registry.scopeOf('providers.instances'), 'environment');
  assert.equal(registry.scopeOf('threads.rules'), 'environment');
  assert.equal(registry.scopeOf('worktree.cleanup'), 'environment');
  assert.equal(registry.scopeOf('schedules.tasks'), 'environment');
  assert.equal(registry.scopeOf('nope'), undefined);
  assert.throws(
    () => new SettingsRegistry([{ key: 'a', scope: 'device' }, { key: 'a', scope: 'environment' }]),
    /重复声明/,
  );
});

test('FR-OPS-01 设备级只存本机，环境级存到对应的环境', async () => {
  const { settings, device, environments } = setup();
  await settings.setDevice('appearance.theme', 'dark');
  await settings.setEnvironment('mac', { 'worktree.cleanup': 'ask' });
  assert.equal(await settings.getDevice('appearance.theme'), 'dark');
  assert.equal(await settings.getEnvironment('mac', 'worktree.cleanup'), 'ask');
  // 另一个环境没有被牵连。
  assert.equal(await settings.getEnvironment('box', 'worktree.cleanup'), undefined);
  assert.deepEqual(environments.store.get('mac'), { 'worktree.cleanup': 'ask' });
  assert.deepEqual(environments.store.get('box'), {});
  // 设备级设置没有进任何环境。
  assert.deepEqual(device.bag, { 'appearance.theme': 'dark' });
  // 再写一个设备级设置，不会冲掉前一个。
  await settings.setDevice('notifications.sound', false);
  assert.deepEqual(device.bag, { 'appearance.theme': 'dark', 'notifications.sound': false });
});

test('FR-OPS-01 写错作用域或写了没声明的键，直接拒绝，整次修改都不生效', async () => {
  const { settings, environments, device } = setup();
  assert.equal(await outcomeOf(() => settings.setEnvironment('mac', { 'appearance.theme': 'dark' })), 'scope-mismatch');
  assert.equal(await outcomeOf(() => settings.setDevice('threads.rules', {})), 'scope-mismatch');
  assert.equal(await outcomeOf(() => settings.getDevice('threads.rules')), 'scope-mismatch');
  assert.equal(await outcomeOf(() => settings.getEnvironment('mac', 'appearance.theme')), 'scope-mismatch');
  assert.equal(await outcomeOf(() => settings.setDevice('not.a.key', 1)), 'unknown-key');
  assert.equal(
    await outcomeOf(() => settings.setEnvironment('mac', { 'threads.rules': {}, 'nope': 1 })),
    'unknown-key',
  );
  assert.deepEqual(environments.writes, []);
  assert.deepEqual(device.bag, {});
});

test('FR-OPS-01 环境不可用：报 target-unavailable，不回落到别的环境', async () => {
  const { settings, environments } = setup();
  environments.offline.add('box');
  assert.equal(await outcomeOf(() => settings.setEnvironment('box', { 'threads.rules': { a: 1 } })), 'target-unavailable');
  assert.equal(await outcomeOf(() => settings.getEnvironment('box', 'threads.rules')), 'target-unavailable');
  // 哪里都没有写。
  assert.deepEqual(environments.writes, []);
  assert.deepEqual(environments.store.get('mac'), {});
  assert.deepEqual(environments.store.get('box'), {});
});

test('FR-OPS-02 「全部环境」是一次显式的批量修改：逐个报告结果，允许部分失败', async () => {
  const { settings, environments } = setup(['mac', 'box', 'laptop']);
  environments.offline.add('laptop');
  const result = await settings.applyToAll(['mac', 'box', 'laptop'], { 'threads.rules': { mode: 'supervised' } });
  assert.deepEqual(result, {
    appliedTo: ['mac', 'box'],
    failed: [{ environmentId: 'laptop', reason: 'target-unavailable' }],
  });
  assert.deepEqual(environments.store.get('laptop'), {});
  assert.deepEqual(environments.store.get('box'), { 'threads.rules': { mode: 'supervised' } });
  // 之后只改一个环境，不会同步给别的环境：这里没有「全局默认值」。
  await settings.setEnvironment('mac', { 'threads.rules': { mode: 'auto' } }); // security-allow(mode-candidate): 测试里显式改一个环境的取值，验证不会同步给别的环境；不是默认值
  assert.deepEqual(await settings.getEnvironment('box', 'threads.rules'), { mode: 'supervised' });
  // 离线的环境连读都读不到，也不会拿别的环境的值来顶替。
  assert.equal(await outcomeOf(() => settings.getEnvironment('laptop', 'threads.rules')), 'target-unavailable');
});

test('FR-OPS-02 批量修改的边界', async () => {
  const { settings, environments } = setup();
  assert.deepEqual(await settings.applyToAll([], { 'threads.rules': 1 }), { appliedTo: [], failed: [] });
  // 重复列出的环境只改一次。
  assert.deepEqual(await settings.applyToAll(['mac', 'mac'], { 'threads.rules': 1 }), { appliedTo: ['mac'], failed: [] });
  // 键不对时一个环境都不碰。
  assert.equal(
    await outcomeOf(() => settings.applyToAll(['mac', 'box'], { 'appearance.theme': 'dark' })),
    'scope-mismatch',
  );
  assert.deepEqual(environments.store.get('box'), {});
});
