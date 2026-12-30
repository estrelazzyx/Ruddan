import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProviderPath, SessionInfo } from '../../lib/transport.ts';
import { canManagePaths, MAX_PROGRAM_PATH, pathChange, pathFailure, validProgramPath } from './provider-path.ts';

it('FR-INS-08 只有握手完成的本机连接同时支持读写时才显示路径设置', () => {
  const local = { kind: 'live', session: null, connectionState: 'online', supports: () => true } as const;
  assert.equal(canManagePaths(local, false), true);
  assert.equal(canManagePaths(local, true), false);
  assert.equal(canManagePaths({ ...local, kind: 'demo' }, false), false);
  assert.equal(canManagePaths({ ...local, session: undefined }, false), false);
  for (const missing of ['provider.paths', 'provider.setPath']) {
    assert.equal(canManagePaths({ ...local, supports: key => key !== missing }, false), false);
  }
  for (const connectionState of ['offline', 'reconnecting', undefined] as const) {
    assert.equal(canManagePaths({ ...local, connectionState }, false), false);
  }
  for (const kind of ['device', 'guest'] as const) {
    const session: SessionInfo = { id: 's', kind, deviceId: null, scopes: ['settings:write', 'provider:read'],
      guestThreadId: null, createdAt: 1, lastActiveAt: 2, idleExpiresAt: 3, revokedAt: null };
    assert.equal(canManagePaths({ ...local, session }, false), false);
  }
});

it('FR-INS-08 绝对路径允许盘符、中文和内部空格，拒绝相对、共享、空白及不可见字符', () => {
  for (const path of ['/opt/homebrew/bin/agent', '/编程工具/Agent CLI/agent', 'C:\\Program Files\\Agent.exe', 'd:/工具/agent.exe']) {
    assert.equal(validProgramPath(path), true);
  }
  for (const path of ['', '.', '/', 'C:\\', 'D:agent', 'agent', '~/bin/agent', './agent', '../bin/agent',
    '//server/share/agent', '\\\\server\\share\\agent', 'file:///bin/agent', '"/bin/agent"', '/bin/', '/bin/.', '/bin/..',
    ' /bin/agent', '/bin/agent ', '/bin/age\nnt', '/bin/\0name', '/bin/\u202eagent', '/bin/\ud800']) {
    assert.equal(validProgramPath(path), false);
  }
  assert.equal(validProgramPath('/' + 'a'.repeat(MAX_PROGRAM_PATH - 1)), true);
  assert.equal(validProgramPath('/' + 'a'.repeat(MAX_PROGRAM_PATH)), false);
});

it('FR-INS-08 更新限于所选程序且携带旧路径，输入框清空不会恢复自动查找', () => {
  const auto: ProviderPath = { binary: 'agent', path: null, valid: null };
  const path = '/Applications/示例工具/agent';
  assert.deepEqual(pathChange(auto, path), { binary: 'agent', path, expectedPath: null });
  assert.equal(pathChange(auto, null), null);
  const stale = { ...auto, path, valid: false };
  assert.deepEqual(pathChange(stale, '/new/agent'), { binary: 'agent', path: '/new/agent', expectedPath: path });
  assert.deepEqual(pathChange(stale, null), { binary: 'agent', path: null, expectedPath: path });
  assert.equal(pathChange(stale, ''), null);
  assert.equal(pathChange(stale, 'relative'), null);
  assert.equal(pathChange(stale, path), null);
});

it('FR-INS-08 冲突和掉线提示重新读取，其他错误不直接展示后端消息', () => {
  assert.equal(pathFailure('conflict'), 'conflict');
  assert.equal(pathFailure('outcome_unknown'), 'uncertain');
  assert.equal(pathFailure('offline'), 'uncertain');
  assert.equal(pathFailure('invalid_params'), 'notExecutable');
  assert.equal(pathFailure('unexpected /private/path'), 'failed');
});
