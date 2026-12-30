import assert from 'node:assert/strict';
import { it } from 'node:test';
import { activityDisplay, activityTitle } from './display.ts';

const event = (name: string, input: string | null, summary = 'private-summary') =>
  ({ type: 'tool.call' as const, name, input, summary, callId: 'private-call-id' });

it('FR-OPS-05 Codex 使用命令本身，旧版缺少输入时才读摘要', () => {
  const expected = { kind: 'command', name: 'command', command: 'git status --short' };
  assert.deepEqual(activityDisplay(event('command', '  git   status --short  ', 'pwd')), expected);
  assert.deepEqual(activityDisplay(event('command', null, 'git status --short')), expected);
  assert.deepEqual(activityDisplay(event('command', null, 'bash -lc "git status --short"')), expected);
  assert.deepEqual(activityDisplay(event('command', "/bin/zsh -lc 'git status --short'")), expected);
  assert.deepEqual(activityDisplay(event('command', '["git","status","--short"]')), expected);
});

it('FR-OPS-05 Claude、OpenCode 和 ACP 仅提取明确的命令，不返回描述、目录、环境或调用标识', () => {
  for (const [name, command] of [
    ['Bash', 'npm test'], ['shell', 'npm test'], ['execute', ['npm', 'test']],
    ['exec_command', ['/usr/bin/bash', '-c', 'npm test']], ['tool', 'npm test'],
  ] as const) {
    const input = JSON.stringify({ command, description: 'private-desc', cwd: '/private-project', env: { FLAG: 'private-value' } });
    assert.deepEqual(activityDisplay(event(name, input)), { kind: 'command', name, command: 'npm test' });
  }
  assert.equal(activityDisplay(event('execute', '["sh","-lc","npm test"]')).command, 'npm test');
  assert.equal(activityDisplay(event('execute', '{"command":"npm","args":["test"]}')).command, 'npm test');
  assert.equal(activityDisplay(event('Bash', null, 'Bash npm test')).command, 'npm test');
  assert.equal(activityDisplay(event('tool', null, '$ npm test')).command, 'npm test');
  assert.equal(activityDisplay(event('tool', null, '执行命令：npm test')).command, 'npm test');
});

it('FR-OPS-05 既有常用测试、构建、版本和状态检查可以原样展示', () => {
  for (const command of [
    'pwd', 'ls -la', 'git diff --stat', 'git log --oneline -5', 'git rev-parse --abbrev-ref HEAD',
    'npm run typecheck', 'pnpm run build', 'yarn test', 'bun test', 'node --test', 'npx tsc --noEmit',
    'python3 -m pytest -q', 'cargo test', 'go test ./...', 'make check', 'dotnet build', 'node --version', 'cat package.json',
  ]) {
    assert.equal(activityDisplay(event('run_command', command)).command, command, command);
  }
});

it('FR-OPS-05 文件操作、搜索、内容预览和一般工具摘要不冒充命令，隐藏 MCP 主机名', () => {
  for (const name of ['fileChange', 'webSearch', 'imageView', 'Read', 'edit', 'background-task', 'tool']) {
    const expected = { name, kind: 'tool', command: null };
    assert.deepEqual(activityDisplay(event(name, 'git status', 'npm test')), expected);
    assert.deepEqual(activityDisplay(event(name, '{"description":"npm test","path":"/private-home"}')), expected);
    assert.deepEqual(activityDisplay(event(name, null, 'npm test')), expected);
    if (name !== 'tool') {
      assert.deepEqual(activityDisplay(event(name, '{"command":"npm test","body":"private-data"}')), expected);
      assert.deepEqual(activityDisplay(event(name, null, '$ npm test')), expected);
    }
  }
  for (const name of ['mcp__private-host__search', 'private-host.local/search']) {
    assert.deepEqual(activityDisplay(event(name, 'private-input')), { name: 'mcp/search', kind: 'tool', command: null });
  }
});

it('FR-SEC-03 敏感参数、私有地址、凭据、任意位置参数、脚本和 shell 表达式连同命令整体隐藏', () => {
  for (const command of [
    'git status --token private-value', 'npm test -- --password private-value', 'npm test -- --api-key=private-value',
    'npm test private-value', 'PRIVATE_FLAG=private-value npm test', 'npm test $PRIVATE_FLAG', "echo 'private-data'",
    'curl -H "Authorization: Bearer private-key" https://internal.invalid', 'ssh private-user@private-host',
    'git clone https://private-user:private-pass@private-host.invalid/repo', 'npm test --registry 10.0.0.1',
    'git status && pwd', 'pwd | cat', 'git diff > /tmp/private', 'node -e "private-code"', 'npm test\npwd',
    'git status\x1b[31m', 'git status\u202estuff', 'npm test\u200b', 'cat .env', 'cat /Users/private/file',
    "sh -c 'git status; echo private'", 'git status $(pwd)', 'pwd # private-comment', 'echo ghp_testprivate',
  ]) {
    for (const raw of [command, JSON.stringify({ command }), JSON.stringify({ command: ['bash', '-lc', command] })]) {
      assert.deepEqual(activityDisplay(event('Bash', raw, 'npm test')), { name: 'Bash', kind: 'command', command: null });
    }
  }
});

it('FR-OPS-05 损坏、截断或类型不合法的输入不回退到看似安全的摘要', () => {
  for (const input of [
    '{"command":"npm test"…', '…npm test', '{"command":false}', '{}', '{"nested":{"command":"npm test"}}',
    '{"command":"npm test","args":"private"}', '["npm","test",42]', '["npm",""]', '[]', 'a'.repeat(4097),
    JSON.stringify({ command: 'npm test', args: ['--secret', 'private-token'] }),
    JSON.stringify({ command: 'npm test', description: 'a'.repeat(4097) }),
  ]) {
    assert.deepEqual(activityDisplay(event('command', input, 'npm test')), { name: 'command', kind: 'command', command: null });
  }
});

it('FR-SEC-03 工具名和线程标题也要脱敏，检查完整内容后再按字符截短', () => {
  for (const label of [
    'https://private.invalid/rpc?x=private', 'ssh user@private', '192.0.2.1:443', '[2001:db8::1]', 'internal.local',
    'TOKEN=private', 'BASIC private', 'Authorization: private', 'sk-test', 'ghp_1234567890123456789',
    'password: private', '密钥 private', 'file\nnext', 'name\u202e', '/private-home/bin', 'C:\\Users\\private',
  ]) {
    assert.deepEqual(activityDisplay(event(label, 'private-input')), { kind: 'tool', name: 'tool', command: null });
    assert.equal(activityTitle(label), '[REDACTED]');
  }
  assert.equal(activityTitle('  修复 task-runner #123  '), '修复 task-runner #123');
  assert.equal(activityTitle('🧪'.repeat(81)), '🧪'.repeat(79) + '…');
  assert.equal(activityTitle('修'.repeat(100) + ' PRIVATE_FLAG=private'), '[REDACTED]');
});
