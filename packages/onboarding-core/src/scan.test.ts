import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KNOWN_AGENTS } from './guidance.ts';
import { AGENT_STATUS, SCAN_OUTCOME } from './messages.ts';
import { runFirstRunScan, triage } from './scan.ts';
import type { AgentCheckResult } from './scan.ts';

function result(id: string, status: AgentCheckResult['status']): AgentCheckResult {
  return { id, label: id, binary: id, status, version: null };
}

test('FR-INS-03 FR-INS-04 FR-INS-08 triage：取最拦路的那个结论', () => {
  assert.equal(triage([]), 'noAgents');
  assert.equal(triage([result('a', 'installed')]), 'ready');
  assert.equal(triage([result('a', 'notLoggedIn'), result('b', 'installed')]), 'ready');
  assert.equal(triage([result('a', 'notLoggedIn')]), 'needsLogin');
  assert.equal(triage([result('a', 'unknown'), result('b', 'notOnPath')]), 'loginUnknown');
  assert.equal(triage([result('a', 'notOnPath')]), 'notOnPath');
  assert.equal(triage([result('a', 'notInstalled'), result('b', 'notOnPath')]), 'notOnPath');
  assert.equal(triage([result('a', 'notInstalled')]), 'noAgents');
});

test('FR-INS-04 一个智能体都没装：给出官方指引与通用终端', async () => {
  const summary = await runFirstRunScan(KNOWN_AGENTS, () => ({ status: 'notInstalled', version: null }));
  assert.equal(summary.outcome, 'noAgents');
  assert.deepEqual(summary.usable, []);
  assert.equal(summary.genericTerminal, true);
  assert.deepEqual(summary.guidance.map((item) => item.id), KNOWN_AGENTS.map((agent) => agent.id));
  // 哪些指引核实过、哪些没有，如实带出来，不装作都有。
  const byId = new Map(summary.guidance.map((item) => [item.id, item.install]));
  assert.equal(byId.get('claude')?.status, 'reachable');
  assert.equal(byId.get('codebuddy')?.status, 'reachable');
  assert.equal(byId.get('zcode')?.status, 'reachable');
  assert.equal(byId.get('kimi')?.status, 'reachable');
  assert.equal(byId.get('kimi')?.url, 'https://github.com/MoonshotAI/kimi-code');
  for (const item of summary.guidance) {
    assert.equal(item.install.url.startsWith('https://'), item.install.status !== 'none', item.id);
  }
});

test('FR-INS-03 FR-INS-08 装了但未登录：如实区分，不说成未安装，也不给安装指引', async () => {
  const summary = await runFirstRunScan(
    KNOWN_AGENTS,
    (agent) =>
      agent.id === 'claude' ? { status: 'notLoggedIn', version: '2.1.0' } : { status: 'notInstalled', version: null },
  );
  assert.equal(summary.outcome, 'needsLogin');
  const claude = summary.agents.find((agent) => agent.id === 'claude');
  assert.equal(claude?.status, 'notLoggedIn');
  assert.equal(claude?.version, '2.1.0');
  assert.equal(summary.agents.find((agent) => agent.id === 'codex')?.status, 'notInstalled');
  assert.notEqual(AGENT_STATUS.notLoggedIn.zh, AGENT_STATUS.notInstalled.zh);
  assert.notEqual(AGENT_STATUS.notLoggedIn.en, AGENT_STATUS.notInstalled.en);
  assert.deepEqual(summary.guidance, []);
  // 指引是「在官方命令行里登录」，不是 Ruddan 替用户登录。
  assert.match(SCAN_OUTCOME.needsLogin.hint.zh, /官方命令行里登录/);
  assert.match(SCAN_OUTCOME.needsLogin.hint.zh, /Ruddan 不替你登录，也不读取它的凭据/);
});

test('FR-INS-03 登录状态未知时结论是「未知」，不冒充已登录', async () => {
  const summary = await runFirstRunScan(KNOWN_AGENTS, () => ({ status: 'unknown', version: null }));
  assert.equal(summary.outcome, 'loginUnknown');
  assert.deepEqual(summary.usable, []);
  assert.match(SCAN_OUTCOME.loginUnknown.hint.zh, /无法确认/);
});

test('FR-INS-03 FR-INS-08 不在搜索路径里：指向设置，而不是让人重装', async () => {
  const summary = await runFirstRunScan(KNOWN_AGENTS, () => ({ status: 'notOnPath', version: null }));
  assert.equal(summary.outcome, 'notOnPath');
  assert.deepEqual(summary.guidance, []);
  assert.match(SCAN_OUTCOME.notOnPath.hint.zh, /设置里.*二进制/);
});

test('FR-INS-03 正常：已安装的智能体可以直接用', async () => {
  const summary = await runFirstRunScan(
    KNOWN_AGENTS,
    (agent) => (agent.id === 'codex' || agent.id === 'claude' ? { status: 'installed', version: '1.0' } : { status: 'notInstalled', version: null }),
  );
  assert.equal(summary.outcome, 'ready');
  assert.deepEqual(summary.usable, ['claude', 'codex']);
});

test('FR-INS-03 检查函数抛错时记成未知；标识以清单为准，每个智能体只检查一次', async () => {
  const calls: string[] = [];
  const summary = await runFirstRunScan(KNOWN_AGENTS, (agent) => {
    calls.push(agent.binary);
    if (agent.id === 'claude') throw new Error('boom');
    // 运行时多返回了一个标识：不允许它改写清单里的归属。
    return { status: 'installed', version: '9.9', id: 'someone-else' };
  });
  assert.deepEqual(calls, KNOWN_AGENTS.map((agent) => agent.binary));
  assert.equal(summary.agents[0]?.id, 'claude');
  assert.equal(summary.agents[0]?.label, 'Claude Code');
  assert.equal(summary.agents[0]?.status, 'unknown');
  assert.equal(summary.agents[1]?.id, 'codex');
  assert.equal(summary.usable.includes('claude'), false);
  assert.equal(summary.usable.includes('codex'), true);
});
