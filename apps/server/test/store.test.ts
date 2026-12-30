import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EventEnvelope } from '@marina/contracts';
import { bootKernel, createThread, tempDir, type Kernel } from './helpers.ts';

const readAll = (kernel: Kernel, threadId: string): EventEnvelope[] =>
  kernel.orchestrator.readEvents(threadId, 1, 1000);

describe('Store：事件、投影、回执、副作用（DP-6）', () => {
  it('DP-6 事件序号在线程内单调递增，可以从游标读取', async () => {
    const kernel = bootKernel(tempDir('store'));
    try {
      const threadId = await createThread(kernel);
      kernel.store.transaction((tx) => {
        for (let i = 0; i < 5; i += 1) tx.appendEvent(threadId, { type: 'text.delta', text: String(i) }, 1000 + i);
      });
      assert.deepEqual(
        readAll(kernel, threadId).map((event) => event.seq),
        [1, 2, 3, 4, 5, 6],
      );
      assert.deepEqual(
        kernel.orchestrator.readEvents(threadId, 4, 100).map((event) => event.seq),
        [4, 5, 6],
      );
      assert.deepEqual(
        kernel.orchestrator.readEvents(threadId, 1, 2).map((event) => event.seq),
        [1, 2],
      );
      assert.equal(kernel.store.getThread(threadId)?.lastSeq, 6);
    } finally {
      kernel.close();
    }
  });

  it('DP-6 事务中途出错时全部回滚，什么都不留', async () => {
    const kernel = bootKernel(tempDir('store-rollback'));
    try {
      const threadId = await createThread(kernel);
      assert.throws(() =>
        kernel.store.transaction((tx) => {
          tx.appendEvent(threadId, { type: 'text.delta', text: '写了一半' }, 1);
          throw new Error('模拟事务中途出错');
        }),
      );
      assert.equal(readAll(kernel, threadId).length, 1, '只应该剩下建线程时的那一条事件');
      assert.equal(kernel.store.inTransaction, false, '回滚之后不应该还留在事务里');
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-14 回执与副作用在同一个事务里提交，失败时一起回滚', async () => {
    const kernel = bootKernel(tempDir('store-receipt'));
    try {
      const threadId = await createThread(kernel);
      kernel.store.transaction((tx) => {
        tx.putReceipt('cmd-1', { commandId: 'cmd-1', ok: true, warning: null });
        tx.enqueueEffect(threadId, { type: 'send', text: '你好' }, 1);
      });
      assert.deepEqual(kernel.store.getReceipt('cmd-1'), { commandId: 'cmd-1', ok: true, warning: null });
      assert.equal(kernel.store.listPendingEffects().length, 1);

      assert.throws(() =>
        kernel.store.transaction((tx) => {
          tx.putReceipt('cmd-2', { commandId: 'cmd-2', ok: true, warning: null });
          tx.enqueueEffect(threadId, { type: 'send', text: '不该留下' }, 2);
          throw new Error('模拟事务中途出错');
        }),
      );
      assert.equal(kernel.store.getReceipt('cmd-2'), null);
      assert.equal(kernel.store.listPendingEffects().length, 1, '失败的那次不应该多出副作用');
    } finally {
      kernel.close();
    }
  });

  it('FR-INB-05 同一个提供方请求只对应一条待办', async () => {
    const kernel = bootKernel(tempDir('store-inbox'));
    try {
      const threadId = await createThread(kernel);
      const item = {
        id: 'item-1',
        threadId,
        requestId: 'req-1',
        kind: 'approval' as const,
        summary: '运行 npm test',
        options: [{ id: 'allow', label: '允许' }],
        createdAt: 1,
        resolvedAt: null,
        resolution: null,
      };
      kernel.store.transaction((tx) => tx.insertInboxItem(item));
      kernel.store.transaction((tx) => {
        assert.equal(tx.findInboxItemByRequest(threadId, 'req-1')?.id, 'item-1');
        assert.throws(() => tx.insertInboxItem({ ...item, id: 'item-2' }), '同一个请求不允许生成第二条');
      });
      assert.equal(kernel.store.listOpenInboxItems(threadId).length, 1);
    } finally {
      kernel.close();
    }
  });

  it('FR-PRV-06 能一次收尾一个线程下全部未处理的待办', async () => {
    const kernel = bootKernel(tempDir('store-inbox-close'));
    try {
      const a = await createThread(kernel, 'create-a');
      const b = await createThread(kernel, 'create-b');
      kernel.store.transaction((tx) => {
        for (const [index, threadId] of [a, a, b].entries()) {
          tx.insertInboxItem({
            id: `item-${index}`,
            threadId,
            requestId: `req-${index}`,
            kind: 'approval',
            summary: '运行命令',
            options: null,
            createdAt: index,
            resolvedAt: null,
            resolution: null,
          });
        }
      });
      const closed = kernel.store.transaction((tx) => tx.resolveOpenInboxItems(a, 'session-exited', 99));
      assert.deepEqual(closed, ['item-0', 'item-1']);
      assert.deepEqual(kernel.store.listOpenInboxItems().map((item) => item.id), ['item-2']);
    } finally {
      kernel.close();
    }
  });
});
