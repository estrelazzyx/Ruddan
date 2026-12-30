import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProviderEvent } from '@marina/provider-core';
import { startOpenCodeSession } from './driver.ts';

it('FR-PRV-06 分配端口期间结束会话，不再启动后台进程', async () => {
  const events: ProviderEvent[] = [];
  let choosePort!: (value: number) => void;
  const port = new Promise<number>(resolve => { choosePort = resolve; });
  let spawned = 0;
  const session = startOpenCodeSession({ threadId: 'one', command: ['/test/opencode'], cwd: process.cwd() },
    event => events.push(event), {
      findPort: () => port,
      spawn: () => { spawned++; throw new Error('不应尝试启动'); },
    });
  session.kill();
  session.kill();
  choosePort(45678);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(spawned, 0);
  assert.equal(session.alive, false);
  assert.deepEqual(events, [{ type: 'exited', exitCode: 0, signal: null }]);
});
