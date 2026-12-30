import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AttachmentError, AttachmentStore } from './attachments.ts';
import { isInside } from './confine.ts';

const MISSING_ID = '0123456789abcdef0123456789abcdef';

function layout(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'marina-attach-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, 'project');
  const data = join(base, 'data');
  mkdirSync(project);
  return { base, project, data, root: join(data, 'attachments') };
}

function outcome(fn: () => unknown): string {
  try {
    fn();
    return 'none';
  } catch (error) {
    return error instanceof AttachmentError ? error.code : 'other';
  }
}

test('FR-WS-09 附件目录在项目目录内时拒绝创建', (t) => {
  const { project } = layout(t);
  const inside = join(project, '.data', 'attachments');
  assert.equal(outcome(() => new AttachmentStore({ root: inside, projectDir: project })), 'E_ATTACHMENT_LOCATION');
  assert.equal(existsSync(join(project, '.data')), false);
});

test('FR-WS-09 项目目录在附件目录内时拒绝创建', (t) => {
  const { data } = layout(t);
  const root = join(data, 'attachments');
  assert.equal(outcome(() => new AttachmentStore({ root, projectDir: join(root, 'proj') })), 'E_ATTACHMENT_LOCATION');
  assert.equal(existsSync(root), false);
});

test('FR-WS-09 附件存放在项目目录之外，读写一致，文件名不参与拼路径', (t) => {
  const { base, project, data, root } = layout(t);
  const store = new AttachmentStore({ root, projectDir: project });
  const bytes = new TextEncoder().encode('hello attachment');
  const stored = store.put(bytes, { name: '..\\..\\evil.sh\u0000.txt', contentType: 'text/plain' });
  assert.match(stored.id, /^[0-9a-f]{32}$/);
  assert.equal(stored.name, 'evil.sh.txt');
  assert.equal(stored.bytes, bytes.byteLength);
  assert.equal(stored.contentType, 'text/plain');

  const path = store.pathFor(stored.id);
  const realData = realpathSync.native(data);
  assert.equal(isInside(project, path), false);
  assert.equal(isInside(realData, path), true);
  assert.equal(path.includes('evil'), false);
  assert.deepEqual(store.read(stored.id), bytes);
  assert.deepEqual(store.get(stored.id), stored);
  assert.deepEqual(store.usage(), { files: 1, bytes: bytes.byteLength });
  // 先写临时文件再改名，目录里不留临时文件。
  assert.deepEqual(readdirSync(dirname(path)), [stored.id, `${stored.id}.json`]);
  // 没填类型时的回落值。
  assert.equal(store.put(new Uint8Array(1), { name: '' }).contentType, 'application/octet-stream');
});

test('FR-WS-09 标识穿越与不存在的标识', (t) => {
  const { project, root } = layout(t);
  const store = new AttachmentStore({ root, projectDir: project });
  for (const bad of [
    '../../etc/passwd',
    '',
    'ABCDEFABCDEFABCDEFABCDEFABCDEFABCDEF',
    '../x',
    `${MISSING_ID}.json`,
    `${MISSING_ID}/../${MISSING_ID}`,
  ]) {
    assert.equal(outcome(() => store.read(bad)), 'E_BAD_ATTACHMENT_ID', bad);
    assert.equal(outcome(() => store.pathFor(bad)), 'E_BAD_ATTACHMENT_ID', bad);
    assert.equal(outcome(() => store.delete(bad)), 'E_BAD_ATTACHMENT_ID', bad);
  }
  assert.equal(store.get(MISSING_ID), null);
  assert.equal(outcome(() => store.read(MISSING_ID)), 'E_NOT_FOUND');
  assert.equal(store.delete(MISSING_ID), false);
});

test('FR-WS-09 预算：单个文件、总量、数量', (t) => {
  const { project, root } = layout(t);
  const store = new AttachmentStore({ root, projectDir: project, maxFileBytes: 100, maxTotalBytes: 150, maxFiles: 2 });
  assert.equal(outcome(() => store.put(new Uint8Array(101), { name: 'big' })), 'E_TOO_LARGE');
  store.put(new Uint8Array(100), { name: 'a' });
  assert.equal(outcome(() => store.put(new Uint8Array(51), { name: 'b' })), 'E_BUDGET_EXCEEDED');
  store.put(new Uint8Array(50), { name: 'c' });
  assert.equal(outcome(() => store.put(new Uint8Array(1), { name: 'd' })), 'E_BUDGET_EXCEEDED');
  assert.deepEqual(store.usage(), { files: 2, bytes: 150 });
  assert.deepEqual(store.list().map((item) => item.name).sort(), ['a', 'c']);
  const first = store.list().find((item) => item.name === 'a');
  assert.equal(store.delete(first?.id ?? ''), true);
  assert.equal(store.get(first?.id ?? ''), null);
  assert.deepEqual(store.usage(), { files: 1, bytes: 50 });
  store.put(new Uint8Array(60), { name: 'e' });
  assert.deepEqual(store.usage(), { files: 2, bytes: 110 });
});

test('FR-WS-09 重启后预算从磁盘重建', (t) => {
  const { project, root } = layout(t);
  const first = new AttachmentStore({ root, projectDir: project });
  first.put(new Uint8Array(30), { name: 'a' });
  first.put(new Uint8Array(40), { name: 'b' });
  const again = new AttachmentStore({ root, projectDir: project, maxTotalBytes: 100 });
  assert.deepEqual(again.usage(), { files: 2, bytes: 70 });
  assert.equal(outcome(() => again.put(new Uint8Array(31), { name: 'c' })), 'E_BUDGET_EXCEEDED');
  assert.deepEqual(again.list().map((item) => item.name).sort(), ['a', 'b']);
});
