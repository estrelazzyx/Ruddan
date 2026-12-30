import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composerDraft, requestDraft } from './composer-drafts.ts';

const thread = { id: 'same', environmentId: 'a' };
const text = '  输入中的中文 🌊\n原样保留  ';

test('问题和审批仅在同一来源的同一请求之间共享草稿，回执前保持锁定', () => {
  const client = {};
  const item = { environmentId: 'a', threadId: 'one', id: 'q', requestId: 'r', kind: 'question' as const };
  const question = requestDraft(client, item);
  question.edit(text);
  assert.equal(requestDraft(client, { ...item }).read().text, text);
  for (const other of [{ ...item, id: 'new' }, { ...item, kind: 'approval' as const },
    { ...item, requestId: 'replaced' }, { ...item, environmentId: 'b' }, { ...item, threadId: 'two' }]) {
    assert.equal(requestDraft(client, other).read().text, '');
  }
  assert.equal(requestDraft({}, item).read().text, '');
  assert.equal(composerDraft(client, { id: 'one', environmentId: 'a' }).read().text, '');
  const fail = question.begin(text);
  assert.ok(fail);
  const reopened = requestDraft(client, item);
  assert.equal(reopened.read().sending, true);
  assert.equal(reopened.begin(text), null);
  fail(false);
  assert.equal(reopened.read().text, text);
  const accepted = reopened.begin(text);
  assert.ok(accepted);
  accepted(true);
  assert.equal(question.read().text, '');
  const choice = question.begin('');
  assert.ok(choice, '直接选择一个选项不要求输入文字');
  assert.equal(reopened.begin(''), null);
  choice(false);
  assert.equal(question.read().sending, false);
});
const session = (id: string) => ({
  id, kind: 'device' as const, deviceId: 'phone', scopes: [], guestThreadId: null,
  createdAt: 1, lastActiveAt: 1, idleExpiresAt: 3, revokedAt: null,
});

test('草稿只在同连接、同会话、同环境的同一线程恢复', () => {
  const connection = { session: session('first') };
  const a = composerDraft(connection, thread);
  const unsubscribe = a.subscribe(() => {});
  a.edit(text);
  unsubscribe();
  assert.equal(composerDraft(connection, { ...thread }).read().text, text);
  assert.equal(composerDraft(connection, { ...thread, environmentId: 'b' }).read().text, '');
  assert.equal(composerDraft(connection, { ...thread, id: 'other' }).read().text, '');
  assert.equal(composerDraft({ ...connection }, thread).read().text, '');
  connection.session = session('new');
  assert.equal(composerDraft(connection, thread).read().text, '');
  const loading = composerDraft(connection, null);
  loading.edit(text);
  assert.equal(loading.read().text, '');
  assert.equal(loading.begin(text), null);
});

test('回执前切页仍锁定本次发送，确认后仅清空源线程', () => {
  const connection = {};
  const source = composerDraft(connection, thread);
  const other = composerDraft(connection, { ...thread, id: 'another' });
  other.edit('别的线程');
  source.edit(text);
  const finish = source.begin(text);
  assert.ok(finish);
  const reopened = composerDraft(connection, { ...thread });
  assert.equal(reopened.read().sending, true);
  assert.equal(reopened.begin(text), null);
  reopened.edit('不可重入');
  assert.equal(reopened.read().text, text);
  let notifications = 0;
  const stop = reopened.subscribe(() => { notifications++; });
  finish(true);
  stop();
  assert.deepEqual(reopened.read(), { text: '', sending: false });
  assert.equal(other.read().text, '别的线程');
  reopened.edit('新的输入');
  finish(false, 'old');
  assert.equal(source.read().text, '新的输入');
  assert.equal(notifications, 1);
});

test('未确认的消息保留重试标识，修改内容时作废，旧回执不能覆盖新请求', () => {
  const connection = {};
  const source = composerDraft(connection, thread);
  source.edit(text);
  assert.equal(source.begin('旧内容'), null);
  const first = source.begin(text);
  assert.ok(first);
  first(false, 'one');
  const reopened = composerDraft(connection, thread);
  reopened.edit(text);
  assert.deepEqual(reopened.read(), { text, sending: false, retryId: 'one' });
  const second = reopened.begin(text);
  assert.ok(second);
  first(true);
  assert.equal(source.read().sending, true);
  second(false, 'one');
  source.edit(text + '修改');
  assert.equal(source.read().retryId, undefined);
  source.edit('  ');
  assert.equal(source.begin('  '), null);
  source.edit('');
  assert.deepEqual(reopened.read(), { text: '', sending: false });
});

test('安装状态变化中止发送时保留原文，切页期间成功的提交也能清除', () => {
  const connection = {};
  const source = composerDraft(connection, thread);
  source.edit(text);
  const blocked = source.begin(text);
  assert.ok(blocked);
  blocked(false);
  const next = composerDraft(connection, thread);
  assert.equal(next.read().text, text);
  const stop = next.subscribe(() => {});
  const finish = next.begin(text);
  assert.ok(finish);
  stop();
  finish(true);
  assert.equal(composerDraft(connection, thread).read().text, '');
});
