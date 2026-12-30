import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DiagnosticStage, DiagnosticsReport } from '../../lib/transport.ts';
import { connectionChecks, sameConnection, stageSummary, type DiagnosticScope } from './connection-checks.ts';

it('FR-OPS-09 离线排查指南在两种语言下均有六项原因与修复建议', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const checks = connectionChecks(locale);
    assert.deepEqual(checks.map(c => c.topic).sort(), ['clock', 'credentials', 'dns', 'host', 'port', 'service']);
    for (const check of checks) {
      assert.ok(check.label);
      assert.ok(check.action.length > 15);
      assert.equal(/[\u4e00-\u9fff]/.test(check.action), locale === 'zh-CN');
    }
  }
});

it('FR-OPS-09 仅结构化握手错误调整建议顺序，超时与未知错误不推断原因，不展示原错误', () => {
  const initial = connectionChecks('zh-CN').map(c => c.topic);
  assert.equal(connectionChecks('zh-CN', 'clock_skew')[0]?.topic, 'clock');
  for (const code of ['proof_rejected', 'wrong_environment', 'key_unusable', 'invalid_grant', 'unauthorized']) {
    const checks = connectionChecks('en', code);
    assert.equal(checks[0]?.topic, 'credentials');
    assert.equal(checks.length, 6);
  }
  for (const reason of ['timeout', 'offline', 'unknown', 'DNS error with private-data']) {
    const checks = connectionChecks('zh-CN', reason);
    assert.deepEqual(checks.map(c => c.topic), initial);
    assert.doesNotMatch(JSON.stringify(checks), /private-data/);
  }
});

function stage(id: string, status: DiagnosticStage['status'], fix: string | null = null): DiagnosticStage {
  return { id, label: id, status, detail: 'detail ' + id, fix };
}

function report(...stages: DiagnosticStage[]): DiagnosticsReport {
  return { stages, generatedAt: 1, recentErrors: [], providers: [] };
}

it('FR-OPS-09 优先突出首个失败阶段并提供对应动作，不将未知环节当成失败', () => {
  const first = stage('clock', 'failed', 'sync clocks');
  const result = stageSummary(report(stage('host', 'ok'), stage('dns', 'unknown'), first, stage('providers', 'failed', 'check PATH')));
  assert.equal(result.failed, first);
  assert.equal(result.failed.fix, 'sync clocks');
  assert.equal(result.help, true);
  assert.equal(stageSummary(report(first, stage('creds', 'skipped'))).help, false);
  assert.equal(stageSummary(report(stage('service', 'failed', '  '))).help, true);
});

it('FR-OPS-09 空结果和跳过项不会被概括成全部检查通过', () => {
  const skipped = stage('dns', 'skipped');
  const passed = stage('host', 'ok');
  for (const result of [report(), report(skipped), report(stage('dns', 'unknown'))]) {
    assert.equal(stageSummary(result).unknown, true);
    assert.equal(stageSummary(result).help, true);
  }
  const partial = stageSummary(report(passed, skipped));
  assert.equal(partial.skipped, true);
  assert.equal(partial.unknown, false);
  assert.equal(partial.help, true);
  assert.equal(stageSummary(report(passed)).help, false);
});

it('FR-OPS-04 断开、重连或切换环境、会话、服务进程和语言时不复用上次报告', () => {
  const scope: DiagnosticScope = { transport: {}, environmentId: 'one', startedAt: 1, sessionId: 'device', locale: 'en' };
  assert.equal(sameConnection(scope, { ...scope }, 'online'), true);
  assert.equal(sameConnection(scope, null, 'online'), false);
  for (const link of ['offline', 'reconnecting'] as const) assert.equal(sameConnection(scope, scope, link), false);
  for (const other of [{ environmentId: 'two' }, { transport: {} }, { sessionId: 'new' }, { startedAt: 2 }, { locale: 'zh-CN' as const }]) {
    assert.equal(sameConnection(scope, { ...scope, ...other }, 'online'), false);
  }
});
