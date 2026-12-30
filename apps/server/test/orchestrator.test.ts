import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientCommand, CommandErrorCode, CommandReceipt, ThreadState } from '@marina/contracts';
import { bootKernel, createThread, tempDir, type Kernel } from './helpers.ts';

const send = (kernel: Kernel, threadId: string, commandId: string, text: string): Promise<CommandReceipt> =>
  kernel.orchestrator.execute({ commandId, type: 'thread.send', threadId, text } satisfies ClientCommand);

const thread = (kernel: Kernel, threadId: string) => kernel.orchestrator.getThread(threadId);
const state = (kernel: Kernel, threadId: string): ThreadState | undefined => thread(kernel, threadId)?.state;
const reason = (kernel: Kernel, threadId: string): string | null | undefined =>
  thread(kernel, threadId)?.stateReason;
const events = (kernel: Kernel, threadId: string) => kernel.orchestrator.readEvents(threadId, 1, 1000);
const stateTrail = (kernel: Kernel, threadId: string): string[] =>
  events(kernel, threadId)
    .filter((event) => event.payload.type === 'thread.state')
    .map((event) => (event.payload.type === 'thread.state' ? `${event.payload.status}:${event.payload.reason}` : ''));
const session = (kernel: Kernel, index = 0) => kernel.adapter?.sessions[index];

describe('Orchestrator：命令、线程状态机与待办', () => {
  it('FR-THR-03 线程状态机：新建 → 运行中 → 等待中 → 运行中 → 空闲 → 归档', async () => {
    const kernel = bootKernel(tempDir('orch'));
    try {
      const threadId = await createThread(kernel);
      assert.equal(state(kernel, threadId), 'idle');

      assert.ok((await send(kernel, threadId, 's1', 'ask-permission')).ok);
      assert.deepEqual(stateTrail(kernel, threadId), ['running:turn:submitted', 'running:session-started', 'waiting:approval']);
      const items = kernel.orchestrator.openInboxItems();
      assert.equal(items.length, 1);
      assert.equal(items[0]?.kind, 'approval');
      assert.deepEqual(
        items[0]?.options?.map((option) => option.id),
        ['allow', 'deny'],
        'FR-PRM-03 提供方给的选项原样透传',
      );

      assert.ok(
        (
          await kernel.orchestrator.execute({
            commandId: 'r1',
            type: 'inbox.respond',
            itemId: items[0]?.id ?? '',
            response: { optionId: 'allow' },
          } satisfies ClientCommand)
        ).ok,
      );
      assert.deepEqual(session(kernel)?.received, ['write:ask-permission', 'respond:req-1-1:allow']);
      assert.equal(kernel.orchestrator.openInboxItems().length, 0, 'FR-INB-05 处理后待办消失');
      assert.equal(state(kernel, threadId), 'running');

      session(kernel)?.finishTurn();
      assert.equal(state(kernel, threadId), 'idle');

      assert.ok(
        (
          await kernel.orchestrator.execute({
            commandId: 'archive',
            type: 'thread.archive',
            threadId,
          } satisfies ClientCommand)
        ).ok,
      );
      assert.equal(kernel.orchestrator.listThreads().length, 0, '归档的线程不在列表里');
      assert.equal(session(kernel)?.alive, false, '归档时会话被结束');
    } finally {
      kernel.close();
    }
  });

  it('FR-INB-05 同一条待办重复答复被拒绝', async () => {
    const kernel = bootKernel(tempDir('orch-dup'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'ask-permission');
      const itemId = kernel.orchestrator.openInboxItems()[0]?.id ?? '';
      assert.ok(
        (
          await kernel.orchestrator.execute({
            commandId: 'r1',
            type: 'inbox.respond',
            itemId,
            response: { optionId: 'allow' },
          } satisfies ClientCommand)
        ).ok,
      );
      const second: CommandReceipt = await kernel.orchestrator.execute({
        commandId: 'r2',
        type: 'inbox.respond',
        itemId,
        response: { optionId: 'deny' },
      } satisfies ClientCommand);
      assert.equal(second.ok, false);
      assert.equal(!second.ok && second.error.code, 'conflict');
      assert.deepEqual(
        session(kernel)?.received,
        ['write:ask-permission', 'respond:req-1-1:allow'],
        '答复只送出去一次',
      );
    } finally {
      kernel.close();
    }
  });

  it('FR-PRM-05 审批或提问未决时直接输入文字，等价于带着反馈回答它', async () => {
    const kernel = bootKernel(tempDir('orch-steer'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'ask-question');
      assert.equal(state(kernel, threadId), 'waiting');
      assert.ok((await send(kernel, threadId, 's2', '用方案 B')).ok);
      assert.deepEqual(session(kernel)?.received, ['write:ask-question', 'respond:req-1-1:用方案 B']);
      assert.equal(kernel.orchestrator.openInboxItems().length, 0);
      assert.ok(
        events(kernel, threadId).some(
          (event) => event.payload.type === 'inbox.resolved' && event.payload.resolution.text === '用方案 B',
        ),
      );
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-14 同一个 commandId 重试只生效一次', async () => {
    const kernel = bootKernel(tempDir('orch-idem'));
    try {
      const create: ClientCommand = {
        commandId: 'same-id',
        type: 'thread.create',
        driverId: 'fake',
        command: ['/fake/agent'],
        cwd: kernel.dataDir,
      };
      const first = await kernel.orchestrator.execute(create);
      const second = await kernel.orchestrator.execute(create);
      assert.deepEqual(second, first, '重试拿回同一张回执');
      assert.equal(kernel.orchestrator.listThreads().length, 1);
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-14 并发提交同一个命令也只生效一次', async () => {
    const kernel = bootKernel(tempDir('orch-concurrent-idem'));
    try {
      const threadId = await createThread(kernel);
      const command: ClientCommand = { commandId: 'same-send', type: 'thread.send', threadId, text: '只发一次' };
      const receipts = await Promise.all([
        kernel.orchestrator.execute(command),
        kernel.orchestrator.execute(command),
        kernel.orchestrator.execute(command),
      ]);
      assert.equal(new Set(receipts.map((receipt) => JSON.stringify(receipt))).size, 1);
      assert.deepEqual(session(kernel)?.received, ['write:只发一次']);
    } finally {
      kernel.close();
    }
  });

  it('FR-THR-03 同一个线程上交错提交多条命令，事件序号连续不重复', async () => {
    const kernel = bootKernel(tempDir('orch-interleave'));
    try {
      const threadId = await createThread(kernel);
      await Promise.all(
        Array.from({ length: 20 }, (_, index) => send(kernel, threadId, `s-${index}`, `第 ${index} 条`)),
      );
      const seqs = events(kernel, threadId).map((event) => event.seq);
      assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => index + 1));
      assert.deepEqual(
        session(kernel)?.received,
        Array.from({ length: 20 }, (_, index) => `write:第 ${index} 条`),
        '按提交顺序送达，一条不少',
      );
    } finally {
      kernel.close();
    }
  });

  it('非法输入一律被拒，且不留下任何东西', async () => {
    const kernel = bootKernel(tempDir('orch-validate'));
    try {
      const create = (commandId: string, patch: Record<string, unknown>): unknown => ({
        commandId,
        type: 'thread.create',
        driverId: 'fake',
        command: ['/x'],
        cwd: kernel.dataDir,
        ...patch,
      });
      const bad: [unknown, CommandErrorCode][] = [
        [null, 'invalid_params'],
        [{ commandId: '', type: 'thread.send', threadId: 'x', text: 'hi' }, 'invalid_params'],
        [create('a', { command: [] }), 'invalid_params'],
        [create('b', { cwd: 'relative/path' }), 'invalid_params'],
        [create('c', { driverId: 'no-such-driver' }), 'invalid_params'],
        [create('f', { env: { 'BAD=KEY': '1' } }), 'invalid_params'],
        [{ commandId: 'g', type: 'not-a-command' }, 'invalid_params'],
        [{ commandId: 'd', type: 'thread.send', threadId: 'missing', text: 'hi' }, 'not_found'],
      ];
      for (const [index, [input, expected]] of bad.entries()) {
        const receipt = await kernel.orchestrator.execute(input);
        assert.equal(receipt.ok, false, `第 ${index} 条应该被拒`);
        assert.equal(!receipt.ok && receipt.error.code, expected, `第 ${index} 条：${JSON.stringify(receipt)}`);
      }
      assert.equal(kernel.orchestrator.listThreads().length, 0);
      assert.equal(kernel.store.listPendingEffects().length, 0);
      assert.equal(kernel.adapter?.sessions.length, 0);
    } finally {
      kernel.close();
    }
  });

  it('线程当前没有会话时，中断被拒绝', async () => {
    const kernel = bootKernel(tempDir('orch-no-session'));
    try {
      const threadId = await createThread(kernel);
      const receipt = await kernel.orchestrator.execute({
        commandId: 'i1',
        type: 'thread.interrupt',
        threadId,
      } satisfies ClientCommand);
      assert.equal(!receipt.ok && receipt.error.code, 'no_session');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRV-06 会话退出时，它提出还没人处理的待办被收尾', async () => {
    const kernel = bootKernel(tempDir('orch-exit'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'ask-permission');
      assert.equal(kernel.orchestrator.openInboxItems().length, 1);
      session(kernel)?.exit(1);
      assert.equal(kernel.orchestrator.openInboxItems().length, 0);
      assert.equal(state(kernel, threadId), 'idle');
      assert.equal(reason(kernel, threadId), 'exited:1');
      assert.equal(kernel.runner.has(threadId), false, '会话退出后不再被持有');
    } finally {
      kernel.close();
    }
  });

  it('会话起不来时留下 error 事件，线程进入失败状态', async () => {
    const kernel = bootKernel(tempDir('orch-spawn-fail'));
    try {
      const threadId = await createThread(kernel);
      if (kernel.adapter === undefined) throw new Error('需要假适配器');
      kernel.adapter.failNextSpawn = true;
      assert.ok((await send(kernel, threadId, 's1', '你好')).ok, '命令本身被接受，失败发生在提交之后');
      assert.equal(state(kernel, threadId), 'failed');
      assert.equal(reason(kernel, threadId), 'spawn-failed');
      assert.equal(events(kernel, threadId).filter((event) => event.payload.type === 'error').length, 1);
      assert.equal(kernel.store.listPendingEffects().length, 0, '失败的副作用不会一直挂着');
    } finally {
      kernel.close();
    }
  });

  it('DP-6 订阅者只看到已提交的事件，并且按序号顺序', async () => {
    const kernel = bootKernel(tempDir('orch-subscribe'));
    try {
      const seen: number[] = [];
      const stop = kernel.orchestrator.subscribe((event) => seen.push(event.seq));
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', '你好');
      assert.deepEqual(seen, events(kernel, threadId).map((event) => event.seq));
      const delivered = seen.length;
      stop();
      await send(kernel, threadId, 's2', '再见');
      assert.equal(seen.length, delivered, '退订之后不再收到');
      assert.ok(events(kernel, threadId).length > delivered, '但事件照常落库');
    } finally {
      kernel.close();
    }
  });

  it('FR-PRV-07 额度受限被记成事件并带重置时间', async () => {
    const kernel = bootKernel(tempDir('orch-limit'));
    try {
      const threadId = await createThread(kernel);
      await send(kernel, threadId, 's1', 'limit');
      assert.deepEqual(
        events(kernel, threadId).find((event) => event.payload.type === 'rate.limited')?.payload,
        { type: 'rate.limited', resetAt: 1893456000000 },
      );
    } finally {
      kernel.close();
    }
  });
});
