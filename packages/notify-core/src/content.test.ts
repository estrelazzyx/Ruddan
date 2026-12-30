import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clip, genericContent, renderContent } from './content.ts';
import type { NotificationRecord } from './types.ts';

const SECRET_BITS = ['修复登录超时', '/Users/me/app', '想执行 npm test', 'sk-live-123456'];

function record(index: number, threadId = 't1'): NotificationRecord {
  return {
    id: `approval:${threadId}:req-${index}`,
    kind: 'approval',
    threadId,
    itemId: `inbox-${index}`,
    requestId: `req-${index}`,
    environmentId: 'env-1',
    at: 1000 + index,
    threadTitle: threadId === 't1' ? '修复登录超时' : `另一个线程 ${threadId}`,
    projectRoot: '/Users/me/app',
    // 摘要里有命令。通知默认不带它（FR-NTF-03）。
    summary: '想执行 npm test',
    state: 'pending',
    stateChangedAt: 1000,
    deliveredAt: null,
    revision: index,
  };
}

describe('通知里写什么', () => {
  it('默认只有线程标题与事件类型：不含摘要、命令、项目路径（FR-NTF-03）', () => {
    const content = renderContent({
      kind: 'approval',
      records: [record(1)],
      afterCursor: 0,
      privacyMode: false,
    });
    assert.equal(content.title, '修复登录超时');
    assert.equal(content.body, '需要你审批');
    assert.equal(content.generic, false);
    const serialized = JSON.stringify(content);
    assert.equal(serialized.includes('想执行'), false);
    assert.equal(serialized.includes('npm test'), false);
    assert.equal(serialized.includes('/Users/me/app'), false);
  });

  it('只有一条时带直达目标（FR-NTF-09）；多条时不带，打开列表', () => {
    const single = renderContent({ kind: 'approval', records: [record(1)], afterCursor: 0, privacyMode: false });
    assert.deepEqual(single.target, { threadId: 't1', itemId: 'inbox-1', environmentId: 'env-1' });
    const merged = renderContent({
      kind: 'approval',
      records: [record(1), record(2, 't2')],
      afterCursor: 0,
      privacyMode: false,
    });
    assert.equal(merged.target, null);
    assert.equal(merged.count, 2);
  });

  it('多条合并：同一个线程的写明条数，多个线程的写明线程数', () => {
    const same = renderContent({ kind: 'ready', records: [record(1), record(2), record(3)], afterCursor: 0, privacyMode: false });
    assert.equal(same.title, '修复登录超时');
    assert.equal(same.body, '线程已就绪（3 条）');
    const several = renderContent({
      kind: 'ready',
      records: [record(1, 'a'), record(2, 'b'), record(3, 'c'), record(4, 'd'), record(5, 'e')],
      afterCursor: 0,
      privacyMode: false,
    });
    assert.equal(several.title, '5 个线程已就绪');
    assert.equal(several.body, '来自 5 个线程，打开查看');
  });

  it('没有标题的线程不崩，显示占位；过长的标题按字符截断', () => {
    const untitled = { ...record(1), threadTitle: null };
    assert.equal(renderContent({ kind: 'failed', records: [untitled], afterCursor: 0, privacyMode: false }).title, '未命名线程');
    const long = { ...record(1), threadTitle: '😀'.repeat(100) };
    const title = renderContent({ kind: 'failed', records: [long], afterCursor: 0, privacyMode: false }).title;
    assert.equal(Array.from(title).length, 80);
    assert.equal(title.endsWith('…'), true);
    assert.equal(clip('短'), '短');
    assert.equal(clip('abcdef', 4), 'abc…');
  });

  it('没有记录就不是一条通知', () => {
    assert.throws(() => renderContent({ kind: 'approval', records: [], afterCursor: 0, privacyMode: false }));
    assert.throws(() => genericContent('approval', 0, 0));
  });
});

describe('隐私模式：只有通用内容（FR-NTF-08）', () => {
  it('一条时写「有一个待审批」；不带你能够辨认出是哪个线程、哪个项目的任何信息', () => {
    const content = renderContent({
      kind: 'approval',
      records: [record(1)],
      afterCursor: 3,
      privacyMode: true,
    });
    assert.equal(content.title, 'Ruddan');
    assert.equal(content.body, '有一个待审批');
    assert.equal(content.generic, true);
    assert.equal(content.target, null);
    assert.equal(content.afterCursor, 3);
    const serialized = JSON.stringify(content);
    for (const bit of SECRET_BITS) {
      assert.equal(serialized.includes(bit), false, `隐私模式的通知里出现了：${bit}`);
    }
  });

  it('多条时只写条数', () => {
    const content = renderContent({
      kind: 'question',
      records: [record(1), record(2, 't2'), record(3, 't3')],
      afterCursor: 0,
      privacyMode: true,
    });
    assert.equal(content.body, '有 3 个问题等你回答');
    assert.equal(content.title, 'Ruddan');
    const serialized = JSON.stringify(content);
    for (const bit of SECRET_BITS) {
      assert.equal(serialized.includes(bit), false);
    }
  });

  it('通用内容的函数只看类别与条数，字段是固定的几个', () => {
    const content = genericContent('ready', 1, 9);
    assert.deepEqual(Object.keys(content).sort(), ['afterCursor', 'body', 'count', 'generic', 'kind', 'target', 'title']);
    assert.equal(genericContent('ready', 1, 0).body, '有线程已就绪');
    assert.equal(genericContent('failed', 4, 0).body, '有 4 个线程失败了');
    assert.equal(genericContent('quota', 1, 0).body, '额度已用尽');
    assert.equal(genericContent('quota', 6, 0).body, '额度已用尽');
  });
});
