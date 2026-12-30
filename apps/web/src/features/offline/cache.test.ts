import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { ThreadEvent } from '../../lib/transport.ts';
import { forReading, mergeSnapshot, snapshot, type Library } from './cache.ts';

const owner = { environmentId: 'env-a', sessionId: 'session-a' };
const thread = { id: 't', title: '对话', updatedAt: 100, lastSeq: 4, cwd: 'private-folder' };
const events: ThreadEvent[] = [
  { threadId: 't', seq: 1, at: 10, payload: { type: 'user.message', text: '请求', followUp: 'send', messageId: 'hidden',
    attachments: [{ name: 'private.txt', delivery: 'inline', bytes: 34, truncated: false }] } },
  { threadId: 't', seq: 2, at: 20, payload: { type: 'tool.call', callId: 'tool', name: 'tool', summary: 'private', input: 'private' } },
  { threadId: 't', seq: 3, at: 30, payload: { type: 'text.delta', text: '答' } },
  { threadId: 't', seq: 4, at: 40, payload: { type: 'text.delta', text: '复' } },
];
const entry = snapshot(thread, events, 120)!;
const data: Library = { ...owner, expiresAt: 999_999_999, threads: [entry] };

it('FR-RMT-16 离线文字按顺序合并，过滤工具、附件和工作目录，不保存落后的历史', () => {
  assert.deepEqual(entry.messages, [{ role: 'user', text: '请求' }, { role: 'assistant', text: '答复' }]);
  assert.doesNotMatch(JSON.stringify(entry), /private|hidden/);
  assert.equal(snapshot(thread, events.slice(0, 3), 130), null);
  assert.equal(snapshot({ ...thread, id: 'other' }, events, 130), null);
  assert.equal(snapshot({ ...thread, lastSeq: 2 }, [events[1]!], 130), null);
});

it('FR-RMT-16 环境、会话、设备凭据和闲置期限限制离线读取', () => {
  assert.equal(forReading(data, null, 150), null);
  assert.equal(forReading(data, { ...owner, sessionId: 'other' }, 150), null);
  assert.equal(forReading(data, { ...owner, environmentId: 'other' }, 150), null);
  assert.equal(forReading({ ...data, expiresAt: 150 }, owner, 150), null);
  assert.equal(forReading(data, owner, 150)?.threads.length, 1);
  assert.equal(forReading(data, owner, 120 + 86400000)?.threads.length, 0);
  const local = { ...data, sessionId: null };
  assert.deepEqual(forReading(local, null, 150), local);
  assert.equal(forReading(local, owner, 150), null);
});

it('FR-RMT-16 迟到的旧数据不覆盖新版本，清除或更换环境后不会恢复缓存', () => {
  assert.equal(mergeSnapshot(null, owner, entry), null);
  assert.equal(mergeSnapshot(data, { ...owner, environmentId: 'other' }, entry), data);
  assert.equal(mergeSnapshot(data, owner, { ...entry, seq: 3, updatedAt: 500 }), data);
  assert.equal(mergeSnapshot(data, owner, { ...entry, updatedAt: 80 }), data);
  assert.equal(mergeSnapshot(data, owner, { ...entry, savedAt: 100 }), data);
  assert.equal(mergeSnapshot(data, owner, { ...entry, seq: 5 })?.threads[0]?.seq, 5);
});

it('FR-RMT-16 最多保留 12 个会话，每个会话最多 64000 个字符', () => {
  let current = data;
  for (let i = 0; i < 13; i++) current = mergeSnapshot(current, owner, { ...entry, id: String(i) })!;
  assert.deepEqual(current.threads.map(t => t.id), Array.from({ length: 12 }, (_, i) => String(12 - i)));
  const huge = snapshot(thread, [{ ...events[3]!, payload: { type: 'text.delta', text: 'A'.repeat(80000) } }], 120)!;
  assert.ok(huge.partial);
  assert.equal(huge.messages[0]?.text.length, 64000);
});
