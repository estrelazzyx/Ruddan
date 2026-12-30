// 真实 Git 引用锁，确认检查点落盘之前不会继续发送。只在本次测试的临时工作树中操作。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LOCAL_CONNECTION_SCOPES } from '@marina/contracts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { git, makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { within } from '../../apps/server/src/workspace/checkout.ts';
import { until } from '../../tests/e2e/chrome.mjs';

const local = { scopes: LOCAL_CONNECTION_SCOPES, catchUp() {}, follow() {}, unfollow: () => true };

export async function verifyCheckpoints(browser, url, app, dir, adapter) {
  const cwd = realpathSync(makeRepo(dir, '保存重试项目'));
  const core = app.orchestrator;
  const call = (method, params) => dispatch(app.ctx, local, method, params);
  const { thread } = await call('thread.create', { cwd, projectRoot: cwd, driverId: 'fake', command: [process.execPath],
    title: '重试保存检查点', worktree: 'new' });
  const threadId = thread.id;
  assert.ok(within(realpathSync(dir), realpathSync(thread.cwd)));
  const head = git(thread.cwd, ['rev-parse', 'HEAD']);
  const count = adapter.sessions.length;
  await call('thread.send', { threadId, clientMessageId: 'cp-first', text: 'hang' });
  await until(() => adapter.sessions[count]?.received.length === 1, '第一回合启动');
  const session = adapter.sessions[count];
  await call('thread.send', { threadId, clientMessageId: 'cp-next', text: '保存后再发', followUp: 'queue' });
  for (const name of ['一.txt', 'two.txt', 'src/3.md']) write(join(thread.cwd, name), name + '\n');
  const lock = join(cwd, '.git/refs/marina/checkpoints', threadId, '1.lock');
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, '占用本轮的隐藏引用');
  session.finishTurn();
  const phone = await browser.page(url + '/#/threads/' + threadId, true);
  const retry = '[data-checkpoint-retry]';
  await phone.visible(retry);
  await phone.fill('.m-composer__textarea', '未发出的草稿');
  const state = await phone.evaluate(() => ({
    disabled: document.querySelector('.m-composer__row button').disabled,
    text: document.querySelector('[data-checkpoint-pending]').textContent,
    width: document.documentElement.scrollWidth,
  }));
  assert.equal(state.disabled, true);
  assert.match(state.text, /排队的 1 条|1 queued/);
  assert.equal(state.width, 375);
  await phone.click(retry);
  await phone.wait(() => document.querySelector('[data-checkpoint-retry]')?.disabled === false, '锁仍在时可再次重试');
  assert.equal(core.getThread(threadId).statusReason, 'checkpoint-failed');
  assert.deepEqual(session.received, ['write:hang']);
  assert.ok(existsSync(lock));
  unlinkSync(lock);
  await phone.click(retry);
  await until(() => session.received.length === 2, '检查点完成后排队消息才送出');
  await phone.wait(() => !document.querySelector('[data-checkpoint-pending]'), '保存提示关闭');
  assert.deepEqual(session.received, ['write:hang', 'write:保存后再发']);
  assert.equal(await phone.evaluate(() => document.querySelector('.m-composer__textarea').value), '未发出的草稿');
  await phone.click('.m-thread__more > summary');
  await phone.click('[data-checkpoints]');
  await phone.visible('[data-checkpoint-files="3"]');
  assert.equal(await phone.evaluate(() => document.querySelectorAll('.m-rollback__item button').length), 0);
  assert.equal(git(thread.cwd, ['rev-parse', 'HEAD']), head);
  const { checkpoints, pending } = await call('checkpoint.list', { threadId });
  assert.equal(pending, undefined);
  assert.equal(checkpoints[0].turnId, '1');
  assert.equal(checkpoints[0].filesChanged, 3);
  return { files: 3, draftPreserved: true, queuedDeliveries: session.received.length - 1,
    repeatedOriginal: false, branchUnchanged: true, unsupportedRollbackHidden: true };
}
