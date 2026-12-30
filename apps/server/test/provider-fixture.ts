import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOCAL_CONNECTION_SCOPES, type ProviderInstanceConfig, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { LazyShellPath } from '../src/discover.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { waitFor } from './helpers.ts';

export const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
const fake = fileURLToPath(new URL('../../../packages/provider-opencode/test/fixtures/fake-opencode.mjs', import.meta.url));
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

/** 临时提供方程序既可记录自检所用的目录，也能走完整的本机 OpenCode 协议。 */
export function providerFixture(t: TestContext, staticDir?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'marina-profiles-')));
  const program = join(root, '测试 程序');
  const host = join(root, 'host');
  const marker = join(root, 'calls');
  const previous = { MARINA_TEST_PRIVATE: process.env.MARINA_TEST_PRIVATE, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
  process.env.MARINA_TEST_PRIVATE = 'not for child';
  process.env.SSH_AUTH_SOCK = join(root, 'unrelated');
  t.mock.method(LazyShellPath.prototype, 'get', async () => null);
  writeFileSync(program, [
    '#!/bin/sh',
    'if [ -n "$MARINA_TEST_PRIVATE$SSH_AUTH_SOCK" ]; then exit 43; fi',
    'printf "%s|%s|%s|%s|%s|%s|%s|%s\\n" "$1" "$HOME" "$XDG_DATA_HOME" "$TMPDIR" "$MARINA_GROUP" "$PWD" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" >> ' + quote(marker),
    'if [ "$1" = "--version" ]; then echo "v2.6.7 ignore-the-rest"; exit 0; fi',
    'if [ "$1" = "--help" ]; then echo "usage --log-level --profile --model --input-format --output-format --permission-mode"; exit 0; fi',
    'exec ' + quote(process.execPath) + ' ' + quote(fake) + ' "$@"',
  ].join('\n') + '\n', { mode: 0o700 });
  const start = () => createApp({ dataDir: host, staticDir, knownBinaries: [], idleReclaim: false });
  let app = start();
  const restart = async () => { await app.close(); app = start(); };
  t.after(async () => {
    try { await app.close(); } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      // Chrome 的网络进程可能在主进程退出后才写完最后一项临时配置。
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const raw = (method: string, params: unknown, conn = local) => dispatch(app.ctx, conn, method, params);
  const call = <M extends RpcMethodName>(method: M, params: RpcParams<M>, conn = local) =>
    raw(method, params, conn) as Promise<RpcResult<M>>;
  const config = (label: string, values: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig => ({
    label, driverId: 'opencode', program, dataDir: null, args: ['--log-level', 'info'],
    env: { MARINA_GROUP: 'group-' + label }, maxConcurrentTurns: 1, ...values,
  });
  const save = async (label: string, values?: Partial<ProviderInstanceConfig>) =>
    (await call('provider.saveInstance', { config: config(label, values) })).instance;
  const folder = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  const thread = async (providerInstanceId: string, name: string) =>
    (await call('thread.create', { providerInstanceId, cwd: folder(name) })).thread;
  const entries = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n')
    .map(line => {
      const [action, home, data, temp, group, cwd, codex, claude] = line.split('|');
      return { action, home, data, temp, group, cwd, codex, claude };
    }) : [];
  const launches = () => entries().filter(e => !['--version', '--help'].includes(e.action!));
  // 测试程序逐段回显输入。长消息的结束事件可能落在第 400 条之后。
  const events = (id: string) => app.orchestrator.readEvents(id, 1, app.orchestrator.getThread(id)?.lastSeq ?? 0).map(e => e.payload);
  const send = (threadId: string, text: string) => call('thread.send', { threadId, text });
  const wait = (id: string, status: string) => waitFor(() => app.orchestrator.getThread(id)?.status === status, status, 12000);
  const completed = (id: string, turns = 1) => waitFor(() => events(id).filter(e => e.type === 'turn.end' && e.reason === 'completed').length >= turns, '收到完整回合', 12000);
  return { get app() { return app; }, restart, host, root, program, call, raw, config, save, folder, thread, entries, launches, events, send, wait, completed };
}
