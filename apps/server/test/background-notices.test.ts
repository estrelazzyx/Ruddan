import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, type TestContext } from 'node:test';
import { notificationFixture } from './notification-fixture.ts';
import { waitFor } from './helpers.ts';

async function fixture(t: TestContext) {
  const f = await notificationFixture();
  t.after(() => f.close());
  await f.subscribe('background');
  const threadId = await f.create();
  await f.client.call('thread.send', { threadId, text: 'hang', clientMessageId: randomUUID() });
  await waitFor(() => f.fake.sessions[0]?.received.includes('write:hang') === true, '提供方开始执行');
  const session = f.fake.sessions[0]!;
  const notices = async () => (await f.client.call('notification.list', {})).records.filter(r => r.kind === 'ready');
  const start = (taskId: string) => session.report({ type: 'background.started', taskId, name: '后台检查' });
  const end = (taskId: string, outcome?: 'failed' | 'interrupted') =>
    session.report({ type: 'background.ended', taskId, outcome });
  return { f, threadId, session, notices, start, end };
}

it('FR-NTF-01、FR-INB-10 · 收件箱、推送队列和终端仅在最后一项后台工作完成后收到一条就绪提醒', async t => {
  const { f, threadId, session, notices, start, end } = await fixture(t);
  start('child-a');
  start('child-b');
  session.finishTurn();
  end('child-a');
  await f.notices.engine.flush();
  assert.deepEqual(await notices(), []);
  assert.equal(f.service.requests.length, 0);
  end('child-b');
  end('child-b');
  await f.notices.engine.flush();
  assert.equal((await notices()).length, 1);
  assert.equal(f.service.requests.length, 1);
  const content = await f.content(0);
  assert.equal(content.kind, 'ready');
  assert.equal(content.target.threadId, threadId);
  assert.doesNotMatch(JSON.stringify(content), /child-[ab]|后台检查/);
  await f.restart();
  await f.notices.engine.flush();
  assert.equal((await notices()).length, 1);
  assert.equal(f.service.requests.length, 1);
});

for (const reason of ['failed', 'interrupted', 'lost'] as const) {
  it('FR-NTF-01、FR-PRV-06 · 后台工作未确认完成，重启也不发送就绪提醒 · ' + reason, async t => {
    const { f, threadId, session, notices, start, end } = await fixture(t);
    start('worker');
    session.finishTurn();
    if (reason !== 'lost') end('worker', reason);
    await f.notices.engine.flush();
    assert.deepEqual(await notices(), []);
    await f.restart();
    await f.notices.engine.flush();
    assert.equal(f.app.orchestrator.getThread(threadId)?.statusReason, 'background:incomplete');
    assert.deepEqual(await notices(), []);
    assert.equal(f.service.requests.length, 0);
  });
}
