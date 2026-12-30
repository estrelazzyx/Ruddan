import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootKernel, createThread, tempDir, type Kernel } from './helpers.ts';

const events = (kernel: Kernel, threadId: string) => kernel.orchestrator.readEvents(threadId, 1, 1000);

describe('崩溃重启后的恢复（§7.2 可靠性）', () => {
  it('FR-THR-07 有 20 轮对话的线程，服务重启后对话完整可见，并且可以继续发送', async () => {
    const dataDir = tempDir('recover');
    const before = bootKernel(dataDir);
    const threadId = await createThread(before);
    for (let round = 1; round <= 20; round += 1) {
      await before.orchestrator.execute({
        commandId: `send-${round}`,
        type: 'thread.send',
        threadId,
        text: `第 ${round} 轮`,
      });
    }
    const historyBefore = events(before, threadId).map((event) => event.payload);
    before.abandon();

    const after = bootKernel(dataDir);
    try {
      assert.equal(after.orchestrator.listThreads().length, 1);
      const historyAfter = events(after, threadId).map((event) => event.payload);
      assert.deepEqual(historyAfter.slice(0, historyBefore.length), historyBefore, '重启前的每一条事件都还在');
      assert.equal(
        historyAfter.filter((event) => event.type === 'text.delta').length,
        20,
        '20 轮对话的文本都在',
      );
      await after.orchestrator.execute({ commandId: 'after-1', type: 'thread.send', threadId, text: '重启之后' });
      assert.deepEqual(after.adapter?.sessions[0]?.received, ['write:重启之后'], '可以继续发送');
      assert.equal(after.orchestrator.getThread(threadId)?.state, 'idle');
    } finally {
      after.close();
    }
  });

  it('重启前还在跑的线程被标成已恢复，不会假装还在运行', async () => {
    const dataDir = tempDir('recover-running');
    const before = bootKernel(dataDir);
    const threadId = await createThread(before);
    await before.orchestrator.execute({ commandId: 'send-1', type: 'thread.send', threadId, text: 'hang' });
    assert.equal(before.orchestrator.getThread(threadId)?.state, 'running');
    before.abandon();

    const after = bootKernel(dataDir);
    try {
      const thread = after.orchestrator.getThread(threadId);
      assert.equal(thread?.state, 'idle');
      assert.equal(thread?.stateReason, 'recovered');
      assert.equal(thread?.sessionAlive, false);
      assert.ok(
        events(after, threadId).some(
          (event) => event.payload.type === 'thread.state' && event.payload.reason === 'recovered',
        ),
        '恢复本身也是一条事件，不会悄悄发生',
      );
    } finally {
      after.close();
    }
  });

  it('已提交但没执行的副作用被作废，并留下“没有送达”的事件', async () => {
    const dataDir = tempDir('recover-pending');
    const before = bootKernel(dataDir);
    const threadId = await createThread(before);
    const countBefore = events(before, threadId).length;
    // 模拟“命令已提交、进程在执行之前就崩了”：直接写一个待执行的副作用，不执行它。
    before.store.transaction((tx) => tx.enqueueEffect(threadId, { type: 'send', text: '这条不会被送达' }, 1));
    assert.equal(before.store.listPendingEffects().length, 1);
    before.abandon();

    const after = bootKernel(dataDir);
    try {
      assert.equal(after.store.listPendingEffects().length, 0, '残留的副作用不会被执行');
      const added = events(after, threadId).slice(countBefore).map((event) => event.payload);
      assert.equal(added.filter((event) => event.type === 'error').length, 1, '留下一条 error 事件');
      assert.ok(
        added.some(
          (event) => event.type === 'error' && event.message.includes('这条不会被送达'),
        ),
        '事件里写明了是哪条指令没有送达',
      );
      assert.equal(after.adapter?.sessions.length, 0, '恢复时不会去启动提供方');
    } finally {
      after.close();
    }
  });

  it('FR-PRV-06 重启恢复时，没人处理的待办被收尾并留下原因', async () => {
    const dataDir = tempDir('recover-inbox');
    const before = bootKernel(dataDir);
    const threadId = await createThread(before);
    await before.orchestrator.execute({ commandId: 'send-1', type: 'thread.send', threadId, text: 'ask-permission' });
    assert.equal(before.orchestrator.openInboxItems().length, 1);
    before.abandon();

    const after = bootKernel(dataDir);
    try {
      assert.equal(after.orchestrator.openInboxItems().length, 0);
      assert.ok(
        events(after, threadId).some(
          (event) => event.payload.type === 'inbox.resolved' && event.payload.resolution.text === 'recovered',
        ),
      );
      assert.equal(after.orchestrator.getThread(threadId)?.stateReason, 'recovered');
    } finally {
      after.close();
    }
  });

  it('空闲的线程不受恢复影响', async () => {
    const dataDir = tempDir('recover-idle');
    const before = bootKernel(dataDir);
    const threadId = await createThread(before);
    const countBefore = events(before, threadId).length;
    before.abandon();

    const after = bootKernel(dataDir);
    try {
      assert.equal(events(after, threadId).length, countBefore, '没有多出任何事件');
      assert.equal(after.orchestrator.getThread(threadId)?.stateReason, null);
    } finally {
      after.close();
    }
  });

  it('两个实例共用同一个数据库时，各自的事务互不破坏', async () => {
    const dataDir = tempDir('recover-two');
    const first = bootKernel(dataDir);
    const other = bootKernel(dataDir);
    try {
      const a = await createThread(first, 'from-first');
      const b = await createThread(other, 'from-second');
      assert.notEqual(a, b);
      assert.equal(first.orchestrator.listThreads().length, 2);
      assert.equal(other.orchestrator.listThreads().length, 2);
    } finally {
      first.close();
      other.close();
    }
  });
});
