import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createFirstRun } from '@marina/onboarding-core';
import type { AgentCheckStatus, OnboardingView, ScanSummary, SessionInfo } from '../../lib/transport.ts';
import { candidates, currentStep, errorKey, isHost, joinFolder, threadRoute } from './model.ts';

const device: SessionInfo = {
  id: 'paired', kind: 'device', scopes: ['provider:read', 'thread:write'], deviceId: 'phone', guestThreadId: null,
  revokedAt: null, createdAt: 1, lastActiveAt: 2, idleExpiresAt: 3,
};

it('FR-INS-03 只有本机握手就绪且提供完整向导的环境才显示入口', () => {
  const local: Parameters<typeof isHost>[0] = { kind: 'live', session: null, supports: () => true, connectionState: 'online' };
  assert.ok(isHost(local));
  for (const item of [
    { ...local, connectionState: 'offline' }, { ...local, connectionState: 'reconnecting' },
    { ...local, session: undefined }, { ...local, session: device }, { ...local, kind: 'demo' },
    { ...local, session: { ...device, kind: 'guest', guestThreadId: 'one' } },
  ] as const) assert.equal(isHost(item), false);
  for (const key of ['onboarding.get', 'onboarding.firstMessage', 'onboarding.dismiss']) {
    assert.equal(isHost({ ...local, supports: method => method !== key }), false);
  }
});

const agent = (id: string, status: AgentCheckStatus) => ({ id, label: id, binary: id, version: null, status });
const scan: ScanSummary = {
  genericTerminal: true, outcome: 'ready', usable: ['native', 'missing', 'invalid'], guidance: [],
  selectable: ['shell', 'uncertain', 'login', 'native'],
  agents: [agent('native', 'installed'), agent('shell', 'notOnPath'), agent('manual', 'unknown'),
    agent('uncertain', 'unknown'), agent('login', 'notLoggedIn'), agent('invalid', 'overrideInvalid'), agent('missing', 'notInstalled')],
};

it('FR-INS-03 不把仅安装、未登录、已失效或缺少适配器的程序标成可直接使用', () => {
  assert.deepEqual(candidates(scan).map(a => a.id), ['native', 'shell', 'uncertain']);
  assert.deepEqual(candidates({ ...scan, selectable: undefined }).map(a => a.id), ['native']);
});

it('FR-INS-03 只在查找完成时回看结果，不能覆盖恢复的下一步或完成页', () => {
  const view: OnboardingView = {
    state: { ...createFirstRun(100), scan }, revision: 0, terminal: true, workingDirectory: '/',
    next: 'project', disclosure: [], automatic: true, pendingThreadId: null,
  };
  assert.equal(currentStep(view, true), 'scan');
  assert.equal(currentStep(view, false), 'project');
  assert.equal(currentStep({ ...view, next: 'firstMessage' }, true), 'firstMessage');
  assert.equal(currentStep({ ...view, next: null }, true), null);
});

it('FR-INS-03 主机路径按所在系统拼接，线程链接不会混入路由参数', () => {
  assert.equal(joinFolder('/', '中文 项目'), '/中文 项目');
  assert.equal(joinFolder('/Users/test/', '示例'), '/Users/test/示例');
  assert.equal(joinFolder('C:\\', 'work'), 'C:\\work');
  assert.equal(joinFolder('\\\\host\\share', 'work'), '\\\\host\\share\\work');
  assert.equal(threadRoute('test/1?ref=#'), '/threads/test%2F1%3Fref%3D%23');
});

it('FR-INS-03 克隆占用与跨窗口冲突给出不同提示。断线后先读回进度', () => {
  assert.equal(errorKey({ code: 'conflict', data: { reason: 'E_DESTINATION_EXISTS' } }), 'exists');
  assert.equal(errorKey({ code: 'conflict', data: null }), 'conflict');
  assert.equal(errorKey({ code: 'outcome_unknown', data: null }), 'disconnected');
  assert.equal(errorKey({ code: 'unavailable', data: { reason: 'E_TIMEOUT' } }), 'cloneFail');
  assert.equal(errorKey({ code: 'not_found', data: null }), 'missing');
});
