// 测真实入口的依赖边界，不用加载耗时来推断有没有提前加载。子进程与其他测试隔离。
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { join } from 'node:path';
import { temporary } from './host.mjs';

test('默认启动按需加载五个驱动、终端宿主和审查，首次请求仍披露完整方法与能力', async t => {
  const imports = [];
  const hooks = registerHooks({ resolve(specifier, context, next) {
    imports.push(specifier);
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { createApp } = await import('../../apps/server/src/app.ts');
  const { dispatch, IMPLEMENTED_METHODS } = await import('../../apps/server/src/rpc.ts');
  const { LOCAL_CONNECTION_SCOPES } = await import('@marina/contracts');
  const { makeRepo } = await import('../../apps/server/src/workspace/test-helpers.ts');
  const local = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };
  await temporary(async dir => {
    const app = createApp({ dataDir: join(dir, 'db'), knownBinaries: [], idleReclaim: false });
    const call = (method, input = {}) => dispatch(app.ctx, local, method, input);
    try {
      await app.listen(0);
      await call('env.status');
      await call('thread.list');
      const modules = ['pty', 'codex', 'claude', 'acp', 'opencode'].map(id => '@marina/provider-' + id);
      for (const name of [...modules, './review.ts', '@marina/terminal-host', 'node-pty', './issue-search.ts']) {
        assert.equal(imports.includes(name), false, name + ' 不应在空载时加载');
      }
      const methods = [...IMPLEMENTED_METHODS];
      const { adapters } = await call('provider.adapters');
      assert.deepEqual(adapters.map(x => x.id).sort(), ['acp', 'claude', 'codex', 'opencode', 'pty']);
      assert.equal(adapters.filter(a => a.capabilities.output === 'terminal').length, 1);
      for (const name of modules) assert.ok(imports.includes(name), name);
      assert.ok(!imports.includes('node-pty'));
      const cwd = makeRepo(dir);
      const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'pty', command: [process.execPath] });
      assert.ok(!imports.includes('./review.ts'));
      const params = { threadId: thread.id, source: 'uncommitted' };
      const [a, b] = await Promise.all([call('change.get', params), call('change.get', params)]);
      assert.equal(a.pkg.threadId, thread.id);
      assert.equal(a.hash, b.hash);
      assert.ok(imports.includes('./review.ts'));
      assert.ok(!imports.includes('@marina/terminal-host'));
      assert.deepEqual([...IMPLEMENTED_METHODS], methods);
      const { reviewHandlers } = await import('../../apps/server/src/review.ts');
      for (const method of Object.keys(reviewHandlers)) assert.ok(methods.includes(method), method);
    } finally { await app.close(); }
  });
});
