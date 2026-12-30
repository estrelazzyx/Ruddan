import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { versionOf } from '../src/discover.ts';
import { providerFixture } from './provider-fixture.ts';

const quote = (v: string) => "'" + v.replaceAll("'", "'\\''") + "'";
const program = (provider: string, file: string) => fileURLToPath(new URL(
  '../../../packages/provider-' + provider + '/test/fixtures/' + file, import.meta.url));

it('FR-PRV-03 向导未发现默认程序时也可直接选择实例，首条消息的重试不能改用其他身份', async t => {
  const f = providerFixture(t);
  const work = await f.save('工作');
  const personal = await f.save('个人');
  await f.call('onboarding.acknowledge', {});
  const scan = await f.call('onboarding.scan', {});
  assert.deepEqual(scan.summary.selectable, []);
  const step = await f.call('onboarding.skipProject', { reason: 'temporary', revision: scan.revision });
  const payload = { providerInstanceId: work.id, text: '开始', cwd: f.folder('welcome'), revision: step.revision };
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, driverId: 'opencode' }), { code: 'invalid_params' });
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, providerInstanceId: 'missing' }), { code: 'not_found' });
  const first = await f.call('onboarding.firstMessage', payload);
  assert.equal(first.thread?.provider.instanceId, work.id);
  assert.equal(first.thread?.mode, 'supervised');
  await f.completed(first.thread!.id);
  await f.restart();
  assert.equal((await f.call('onboarding.firstMessage', payload)).thread?.id, first.thread?.id);
  await assert.rejects(f.call('onboarding.firstMessage', { ...payload, providerInstanceId: personal.id }), { code: 'conflict' });
  assert.equal(f.launches().length, 1);
  assert.equal(f.launches()[0]?.home, work.dataDir);
});

it('FR-PRV-02 使用默认 Codex 程序即可启动 app-server，显式给定的子命令不重复添加', async t => {
  const f = providerFixture(t);
  const binary = join(f.root, 'codex');
  const fake = program('codex', 'fake-codex-app-server.mjs');
  writeFileSync(binary, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "codex-cli 0.180.0"; exit 0; fi',
    'if [ "$1" = "--help" ]; then echo "app-server --profile"; exit 0; fi',
    'test -z "$MARINA_TEST_PRIVATE" || exit 15',
    'test "$1" = app-server && test "$#" = 1 || exit 18',
    'exec ' + quote(process.execPath) + ' ' + quote(fake) + ' "$@"',
  ].join('\n'), { mode: 0o700 });
  const cwd = f.folder('project');
  for (const args of [[], ['app-server']]) {
    const { thread } = await f.call('thread.create', { driverId: 'codex', command: [binary, ...args], cwd });
    assert.deepEqual(thread.command, [binary, 'app-server']);
    await f.send(thread.id, 'hello');
    await f.completed(thread.id);
  }
  for (const args of [['exec'], ['app-server', 'app-server'], ['app-server', '--listen', 'off'], ['--sandbox=read-only']]) {
    await assert.rejects(f.call('thread.create', { driverId: 'codex', command: [binary, ...args], cwd }), { code: 'invalid_params' });
  }
});

it('FR-PRV-14 对实际实例程序自检后按支持情况选择 Claude 的部分文字参数，两个实例不共享缓存', async t => {
  const f = providerFixture(t);
  const fake = program('claude', 'fake-claude.mjs');
  for (const supported of [false, true]) {
    const binary = join(f.root, supported ? 'new-claude' : 'old-claude');
    const log = binary + '.log';
    writeFileSync(binary, [
      '#!/bin/sh',
      'test -z "$MARINA_TEST_PRIVATE$SSH_AUTH_SOCK" || exit 15',
      'test "$CLAUDE_CONFIG_DIR" = "$HOME/.claude" || exit 19',
      'if [ "$1" = "--version" ]; then echo "2.1.358 (Claude Code)"; exit 0; fi',
      'if [ "$1" = "--help" ]; then echo "--input-format --output-format' + (supported ? ' --include-partial-messages' : '') + '"; exit 0; fi',
      'exec ' + quote(process.execPath) + ' ' + quote(fake) + ' "$@"',
    ].join('\n'), { mode: 0o700 });
    const stored = await f.save('Claude ' + supported, { driverId: 'claude', args: [], program: binary, env: { FAKE_CLAUDE_LOG: log } });
    assert.ok(!existsSync(log));
    const thread = await f.thread(stored.id, 'claude-' + supported);
    await f.send(thread.id, 'hello');
    await f.completed(thread.id);
    const { argv } = JSON.parse(readFileSync(log, 'utf8').split('\n')[0]!) as { argv: string[] };
    assert.equal(argv.includes('--include-partial-messages'), supported);
    assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1], 'stdio');
  }
});

it('FR-PRV-03 探测默认程序同样过滤服务环境并关闭标准输入', async t => {
  const f = providerFixture(t);
  const binary = join(f.root, 'probe');
  writeFileSync(binary, ['#!/bin/sh', 'test -z "$MARINA_TEST_PRIVATE$SSH_AUTH_SOCK" || exit 13',
    'if read -r unused; then exit 16; fi', 'echo "local 1.2.3"'].join('\n'), { mode: 0o700 });
  assert.equal(await versionOf(binary), 'local 1.2.3');
});
