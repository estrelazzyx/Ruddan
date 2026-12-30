import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ptyAdapter } from '@marina/provider-pty';
import { bootKernel, tempDir, waitFor, type Kernel } from './helpers.ts';

const fakeAgent = join(import.meta.dirname, 'fixtures', 'fake-agent.mjs');

/** 把线程里全部终端输出拼成一段文本。 */
const output = (kernel: Kernel, threadId: string): string =>
  Buffer.from(kernel.orchestrator.output.snapshot(threadId).dataBase64, 'base64').toString('utf8');

describe('真实伪终端链路（FR-TRM-02）', () => {
  it('FR-INS-04 只打开终端时启动一次且不写入回车，之后第一次输入照常送达', async () => {
    const kernel = bootKernel(tempDir('pty-start'), new Map([['pty', ptyAdapter]]));
    try {
      const created = await kernel.orchestrator.execute({
        commandId: 'create', type: 'thread.create', driverId: 'pty',
        command: [process.execPath, fakeAgent], cwd: kernel.dataDir,
      });
      if (!created.ok || !created.threadId) throw new Error(JSON.stringify(created));
      const threadId = created.threadId;
      for (const commandId of ['open', 'open', 'open-again']) {
        const receipt = await kernel.orchestrator.execute({ type: 'thread.send', commandId, threadId, text: '', startOnly: true });
        assert.equal(receipt.ok, true);
      }
      await waitFor(() => output(kernel, threadId).includes('fake-agent ready'), '只启动进程');
      assert.ok(!kernel.orchestrator.readEvents(threadId, 1, 100).some(e => e.payload.type === 'user.message'));
      await kernel.orchestrator.execute({ type: 'thread.send', commandId: 'test', threadId, text: 'echo first' });
      await waitFor(() => output(kernel, threadId).includes('[turn-end]'), '手工第一条输入');
      const transcript = output(kernel, threadId);
      assert.equal(transcript.match(/fake-agent ready/g)?.length, 1);
      assert.doesNotMatch(transcript, /unknown:/);
      assert.match(transcript, /first/);
      assert.equal(kernel.orchestrator.readEvents(threadId, 1, 100).filter(e => e.payload.type === 'user.message').length, 1);
    } finally {
      kernel.close();
    }
  });

  it('发送、输出、中断、退出都经过真实的伪终端', async () => {
    const kernel = bootKernel(tempDir('pty'), new Map([['pty', ptyAdapter]]));
    try {
      // 本机没有系统级 Node，也没有任何智能体，所以用当前这个 Node 的绝对路径启动假智能体。
      const created = await kernel.orchestrator.execute({
        commandId: 'create',
        type: 'thread.create',
        driverId: 'pty',
        command: [process.execPath, fakeAgent],
        cwd: kernel.dataDir,
      });
      if (!created.ok || created.threadId === undefined) throw new Error(JSON.stringify(created));
      const threadId = created.threadId;

      await kernel.orchestrator.execute({ commandId: 'send-1', type: 'thread.send', threadId, text: 'echo hello there' });
      await waitFor(() => output(kernel, threadId).includes('[turn-end]'), '假智能体把这一轮输出完');
      assert.ok(output(kernel, threadId).includes('fake-agent ready'), '启动横幅收到了');
      assert.ok(output(kernel, threadId).includes('hello') && output(kernel, threadId).includes('there'));
      assert.equal(kernel.orchestrator.getThread(threadId)?.state, 'running');

      await kernel.orchestrator.execute({ commandId: 'stop', type: 'thread.interrupt', threadId });
      await waitFor(() => output(kernel, threadId).includes('[interrupted]'), '按下 Ctrl-C 之后的输出');
      assert.equal(kernel.orchestrator.getThread(threadId)?.state, 'running', '假智能体收到中断后不退出');

      await kernel.orchestrator.execute({ commandId: 'bye', type: 'thread.send', threadId, text: 'exit 3' });
      await waitFor(() => kernel.orchestrator.getThread(threadId)?.stateReason === 'exited:3', '进程以退出码 3 结束');
      assert.equal(kernel.orchestrator.getThread(threadId)?.state, 'idle');
      assert.equal(kernel.runner.has(threadId), false);
    } finally {
      kernel.close();
    }
  });

  it('进程起不来时留下 error 事件，线程进入失败状态', async () => {
    const kernel = bootKernel(tempDir('pty-missing'), new Map([['pty', ptyAdapter]]));
    try {
      const created = await kernel.orchestrator.execute({
        commandId: 'create',
        type: 'thread.create',
        driverId: 'pty',
        command: ['/nonexistent/marina-test-program'],
        cwd: kernel.dataDir,
      });
      if (!created.ok || created.threadId === undefined) throw new Error(JSON.stringify(created));
      await kernel.orchestrator.execute({
        commandId: 'send',
        type: 'thread.send',
        threadId: created.threadId,
        text: '你好',
      });
      await waitFor(
        () => kernel.orchestrator.getThread(created.threadId ?? '')?.state === 'failed',
        '线程进入失败状态',
      );
      assert.equal(kernel.orchestrator.getThread(created.threadId)?.stateReason, 'spawn-failed');
      assert.ok(
        kernel
          .orchestrator.readEvents(created.threadId, 1, 100)
          .some((event) => event.payload.type === 'error'),
        'FR-PRV-06 失败不会悄悄消失',
      );
    } finally {
      kernel.close();
    }
  });

  it('DP-3 终端驱动的输出是原始终端字节流，拿不到的信号在能力声明里如实写“不支持”', () => {
    assert.equal(ptyAdapter.capabilities.output, 'terminal');
    assert.equal(ptyAdapter.capabilities.structuredRequests, false);
    assert.equal(ptyAdapter.capabilities.detectsTurnEnds, false);
    assert.deepEqual(ptyAdapter.capabilities.permissionModes, []);
  });
});
