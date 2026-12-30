/**
 * 本机通知怎么发（FR-NTF-01、03、06、08、09）：只为新出现的待办发、页面在后台才发、隐私模式、同类合并、直达。
 * 运行：node --test apps/web/src/features/notifications/
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InboxEntry, InboxKind } from '../../lib/transport.ts';
import { createLocalNotifier, type LocalNotice } from './engine.ts';
import { MERGE_WINDOW_MS, type NotifyPolicy } from './policy.ts';

const ON: NotifyPolicy = {
  enabled: true,
  kinds: { approval: true, question: true, ready: true, failed: true, quota: true },
  privacyMode: false,
  quietHours: { enabled: false, start: '22:00', end: '08:00' },
};

function harness(options: { hidden?: boolean; policy?: NotifyPolicy; policyFails?: () => boolean; itemsFail?: () => boolean } = {}) {
  let items: InboxEntry[] = [];
  let now = Date.UTC(2026, 11, 13, 4); // 本机时间的正午前后都行：免打扰关着
  const shown: LocalNotice[] = [];
  let hidden = options.hidden ?? true;
  const notifier = createLocalNotifier({
    texts: {
      generic: (kind) => `generic:${kind}`,
      titled: (kind, title) => `${kind}:${title}`,
      merged: (count) => `merged:${count}`,
      body: () => '点开查看',
    },
    items: async () => {
      if (options.itemsFail?.()) throw new Error('收件箱没读出来');
      return items;
    },
    policy: async () => {
      if (options.policyFails?.()) throw new Error('设置没读出来');
      return options.policy ?? ON;
    },
    canShow: () => hidden,
    show: (notice) => {
      shown.push(notice);
    },
    now: () => now,
  });
  const item = (id: string, kind: InboxKind, threadId = `t-${id}`): InboxEntry => ({
    id,
    kind,
    threadId,
    threadTitle: `标题 ${id}`,
    projectRoot: null,
    environmentId: 'env-1',
    summary: '',
    waitedMs: 0,
    createdAt: now,
    action: 'open',
    command: null,
    paths: null,
    options: null,
    recommendedOptionId: null,
    agentName: null,
    snoozedUntil: null,
  });
  return {
    notifier,
    shown,
    item,
    setItems: (next: InboxEntry[]): void => {
      items = next;
    },
    setHidden: (value: boolean): void => {
      hidden = value;
    },
    tick: (ms: number): void => {
      now += ms;
    },
  };
}

describe('只为新出现的待办发', () => {
  it('打开时已经在收件箱里的不发；之后新来的才发', async () => {
    const h = harness();
    h.setItems([h.item('old-1', 'approval')]);
    await h.notifier.start();
    assert.equal(h.shown.length, 0);

    const fresh = h.item('new-1', 'question');
    h.setItems([h.item('old-1', 'approval'), fresh]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 1);
    assert.equal(h.shown[0]?.title, 'question:标题 new-1');
    assert.equal(h.shown[0]?.path, '/inbox?item=new-1', '点开直达待办');
    assert.equal(h.shown[0]?.silent, false);
  });

  it('同一件事不重复打扰：再读一遍也不会再发', async () => {
    const h = harness();
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    await h.notifier.sync();
    assert.equal(h.shown.length, 1);
  });

  it('处理掉之后又回到收件箱的（稍后处理到点了）不再发', async () => {
    const h = harness();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.start();
    h.setItems([]);
    await h.notifier.sync();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 0);
  });
});

describe('页面在后台才发', () => {
  it('页面在前台时新来的不发（界面自己会显示），之后也不补发', async () => {
    const h = harness({ hidden: false });
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    h.setHidden(true);
    await h.notifier.sync();
    assert.equal(h.shown.length, 0);
  });
});

describe('隐私模式（FR-NTF-08）', () => {
  it('只写通用内容，线程标题不出现在通知里', async () => {
    const h = harness({ policy: { ...ON, privacyMode: true } });
    await h.notifier.start();
    h.setItems([h.item('secret', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 1);
    assert.equal(h.shown[0]?.title, 'generic:approval');
    assert.equal(JSON.stringify(h.shown).includes('标题 secret'), false);
  });
});

describe('按类型开关与免打扰（FR-NTF-01、06）', () => {
  it('关掉的类型不发', async () => {
    const h = harness({ policy: { ...ON, kinds: { ...ON.kinds, ready: false } } });
    await h.notifier.start();
    h.setItems([h.item('a', 'review'), h.item('b', 'failed')]);
    await h.notifier.sync();
    assert.deepEqual(h.shown.map((notice) => notice.title), ['failed:标题 b']);
  });

  it('总开关关了就都不发', async () => {
    const h = harness({ policy: { ...ON, enabled: false } });
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 0);
  });
});

describe('一分钟内同类合并（FR-NTF-09）', () => {
  it('一分钟内 5 个线程先后就绪：只有一个位置，第一条带标题，后面几条并进去、不再响铃', async () => {
    const h = harness();
    await h.notifier.start();
    const all = [1, 2, 3, 4, 5].map((n) => h.item(`r${n}`, 'review'));
    for (let index = 0; index < all.length; index += 1) {
      h.setItems(all.slice(0, index + 1));
      await h.notifier.sync();
      h.tick(10_000);
    }
    assert.equal(h.shown.length, 5);
    assert.deepEqual([...new Set(h.shown.map((notice) => notice.tag))], ['marina:ready'], '同一个 tag：系统里只占一个位置');
    assert.deepEqual(h.shown.map((notice) => [notice.title, notice.silent, notice.count, notice.path]), [
      ['ready:标题 r1', false, 1, '/review/t-r1'],
      ['merged:2', true, 2, '/inbox'],
      ['merged:3', true, 3, '/inbox'],
      ['merged:4', true, 4, '/inbox'],
      ['merged:5', true, 5, '/inbox'],
    ]);
  });

  it('审批的第一条不等合并窗口，立刻就发', async () => {
    const h = harness();
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 1);
    assert.equal(h.shown[0]?.silent, false);
  });

  it('过了一分钟再来的另发一条', async () => {
    const h = harness();
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    h.tick(MERGE_WINDOW_MS);
    h.setItems([h.item('a', 'approval'), h.item('b', 'approval')]);
    await h.notifier.sync();
    assert.deepEqual(h.shown.map((notice) => [notice.title, notice.silent]), [
      ['approval:标题 a', false],
      ['approval:标题 b', false],
    ]);
  });
});

describe('读不到的时候', () => {
  it('收件箱没读出来：第一次读成的那一次算基线（不为它里面的发），之后新来的照常发', async () => {
    let failing = true;
    const h = harness({ itemsFail: () => failing });
    await h.notifier.start();
    failing = false;
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 0, '页面打开时就已经在收件箱里的，不算新来的');
    h.setItems([h.item('a', 'approval'), h.item('b', 'approval')]);
    await h.notifier.sync();
    assert.deepEqual(h.shown.map((notice) => notice.title), ['approval:标题 b']);
  });

  it('设置没读出来：先不发，也不把这些待办当成见过；读到设置之后再补发', async () => {
    let failing = true;
    const h = harness({ policyFails: () => failing });
    await h.notifier.start();
    h.setItems([h.item('a', 'approval')]);
    await h.notifier.sync();
    assert.equal(h.shown.length, 0);
    failing = false;
    await h.notifier.sync();
    assert.deepEqual(h.shown.map((notice) => notice.title), ['approval:标题 a']);
  });
});

it('FR-NTF-08 切换隐私模式立即生效，读取设置失败时不沿用旧标题', async () => {
  const policy = { ...ON };
  let unavailable = false;
  const h = harness({ policy, policyFails: () => unavailable });
  await h.notifier.start();
  h.setItems([h.item('public', 'question')]);
  await h.notifier.sync();
  policy.privacyMode = true;
  unavailable = true;
  h.setItems([h.item('secret', 'approval')]);
  await h.notifier.sync();
  assert.equal(h.shown.length, 1);
  unavailable = false;
  await h.notifier.sync();
  assert.equal(h.shown[1]?.title, 'generic:approval');
  assert.equal(h.shown[1]?.path, '/notifications');
  assert.doesNotMatch(JSON.stringify(h.shown[1]), /secret/);
});
