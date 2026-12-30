import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { LOCAL_CONNECTION_SCOPES, type RpcMethodName, type RpcParams, type RpcResult } from '@marina/contracts';
import type { ForkForRollbackInput, ProviderAdapter } from '@marina/provider-core';
import { createApp } from '../src/app.ts';
import { dispatch, type Connection } from '../src/rpc.ts';
import { git, makeRepo, write } from '../src/workspace/test-helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { waitFor } from './helpers.ts';

const local: Connection = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };

export async function restoreFixture(t: TestContext, options: { staticDir?: string; worktree?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'marina-restore-')));
  const repo = makeRepo(root, '项目目录 with spaces');
  const head = git(repo, ['rev-parse', 'HEAD']);
  const driver = new FakeAdapter();
  const forks: ForkForRollbackInput[] = [];
  let fork: NonNullable<ProviderAdapter['forkForRollback']> = async p => ({ sessionId: 'fork-' + forks.length, providerTurnId: p.providerTurnId });
  const adapter: ProviderAdapter = {
    id: driver.id, capabilities: { ...driver.capabilities, supportsResume: true, supportsRollback: true },
    startSession(input, emit) {
      const session = driver.startSession(input, emit);
      emit({ type: 'session.ready', sessionId: input.resumeSessionId ?? 'native-session' });
      return session;
    },
    async forkForRollback(input) {
      forks.push(input);
      return fork(input);
    },
  };

  const boot = () => createApp({
    dataDir: join(root, 'data'), idleReclaim: false, knownBinaries: [],
    adapters: new Map([[adapter.id, adapter]]), staticDir: options.staticDir,
  });
  let app = boot();
  const restart = async () => { await app.close(); app = boot(); };
  t.after(async () => {
    try { await app.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  const call = <M extends RpcMethodName>(method: M, params: RpcParams<M>, conn = local) =>
    dispatch(app.ctx, conn, method, params) as Promise<RpcResult<M>>;
  const { thread } = await call('thread.create', {
    cwd: repo, projectRoot: repo, driverId: 'fake', command: [process.execPath],
    title: '检查点与回滚', worktree: options.worktree ? 'new' : 'root',
  });
  const { id: threadId, cwd } = thread;
  let count = 0;
  const session = () => driver.sessions.at(-1)!;
  const start = async () => {
    const submitted = ++count;
    await call('thread.send', { threadId, text: 'hang', clientMessageId: 'send-' + submitted });
    await waitFor(() => driver.sessions.flatMap(s => s.received).filter(entry => entry === 'write:hang').length >= submitted, '本轮已送达');
  };
  const finish = (turn?: string) =>
    session().report({ type: 'turn.ended', reason: 'completed', ...(turn ? { providerTurnId: turn } : {}) });
  const turn = async (position: string | null = 'confirmed') => {
    await start();
    write(join(cwd, 'src/a.js'), '第' + count + '版');
    write(join(cwd, '文档/说明.md'), '文档' + count);
    if (count % 2 !== 0) rmSync(join(cwd, 'README.md'), { force: true });
    else write(join(cwd, 'README.md'), 'README' + count);
    finish(position === 'confirmed' ? 'native-turn-' + count : position ?? undefined);
  };
  const list = async () => (await call('checkpoint.list', { threadId })).checkpoints;
  const request = async (id = '1') => {
    const target = (await list()).find(c => c.id === id);
    return { threadId, checkpointId: id, allowShared: !options.worktree, expectedVersion: target?.restoreVersion };
  };
  const events = () => app.orchestrator.readEvents(threadId, 1, 500).map(e => e.payload);
  const spec = () => app.orchestrator.store.getThreadSpec(threadId)!;
  const files = () => ['src/a.js', '文档/说明.md', 'README.md'].map(name =>
    existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : null);
  return {
    get app() { return app; }, threadId, root, repo, cwd, head, driver, forks, session, start, finish, turn, list, files, request, call, spec, events,
    restart, setFork: (run: typeof fork) => { fork = run; },
  };
}
