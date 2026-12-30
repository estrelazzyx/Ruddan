import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { RpcMethodName, RpcParams, RpcResult } from '@marina/contracts';
import { createApp } from '../src/app.ts';
import { LazyShellPath } from '../src/discover.ts';
import { dispatch } from '../src/rpc.ts';
import { makeRepo, scratch } from '../src/workspace/test-helpers.ts';
import { local } from './provider-fixture.ts';
import { FakeAdapter } from './fake-adapter.ts';

export async function jobHost(t: TestContext, options: Partial<Parameters<typeof createApp>[0]> = {}, plans: string[] = [], efforts: string[] = []) {
  const root = scratch('jobs');
  const repo = realpathSync(makeRepo(root.dir));
  const model = (id: string) => {
    const provider = new FakeAdapter();
    return { provider, adapter: { id, capabilities: { ...provider.capabilities, supportsModelSelection: true,
      ...(efforts.includes(id) ? { supportsTurnEffort: true } : {}),
      ...(plans.includes(id) ? {supportsPlan:true, reportsPlanBody: id === 'codex', planInFullAccess: id === 'codex'} : {}) },
      startSession: provider.startSession.bind(provider) } };
  };
  const claude = model('claude'), codex = model('codex');
  t.mock.method(LazyShellPath.prototype, 'get', async () => null);
  const open = () => createApp({ ...options, dataDir: join(root.dir,'host'), knownBinaries: ['claude','codex'], idleReclaim:false,
    adapters: new Map([['claude', claude.adapter],['codex', codex.adapter]]) });
  let app = open();
  t.after(async () => { try { await app.close(); } finally { root.cleanup(); } });
  const restart = async () => { await app.close(); app = open(); };
  const raw = (method: string, params: unknown, conn = local) => dispatch(app.ctx, conn, method, params);
  const call = <M extends RpcMethodName>(name: M, params: RpcParams<M>, conn = local) => raw(name,params,conn) as Promise<RpcResult<M>>;
  for (const binary of ['claude','codex']) await call('provider.setPath', { binary, expectedPath:null, path:process.execPath });
  const project = await call('project.open', { path:repo });
  const create = async () => (await call('thread.create', {
    title:'测试父对话', driverId:'claude', command:['claude'], projectRoot:repo, worktree:'root',
  })).thread;
  // 暂停下一次启动前的程序解析。所有用例都用 finally 释放，不依赖定时器竞速。
  const pauseNextLaunch = () => {
    const paths = app.ctx.providerPaths;
    const resolve = paths.resolve.bind(paths);
    let release!: () => void;
    let entered = false;
    const wait = new Promise<void>(done => { release = done; });
    const probe = t.mock.method(paths, 'resolve', async (command: string[]) => {
      if (!entered) { entered = true; await wait; }
      return resolve(command);
    });
    return { entered: () => entered, calls: () => probe.mock.callCount(), release };
  };
  const events = (id: string) => app.orchestrator.readEvents(id,1,app.orchestrator.getThread(id)!.lastSeq).map(e=>e.payload);
  return { get app() { return app; }, pauseNextLaunch, create, call, raw, restart, repo, project, dir:root.dir, events,
    claude:claude.provider, codex:codex.provider };
}
