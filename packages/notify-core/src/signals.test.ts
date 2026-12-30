import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InboxEntry, ThreadEvent } from '@marina/contracts';
import { resolutionFromThreadEvent, signalFromInboxEntry, signalFromThreadEvent } from './signals.ts';

function entry(patch: Partial<InboxEntry> = {}): InboxEntry {
  return {
    id: 'inbox-1',
    kind: 'approval',
    threadId: 't1',
    requestId: 'req-1',
    threadTitle: '修复登录超时',
    projectRoot: '/Users/me/app',
    environmentId: 'env-1',
    summary: '想执行 npm test',
    waitedMs: 0,
    createdAt: 1000,
    action: 'respond',
    command: ['npm', 'test'],
    paths: null,
    options: null,
    recommendedOptionId: null,
    agentName: null,
    snoozedUntil: null,
    ...patch,
  };
}

function event(seq: number, payload: ThreadEvent['payload']): ThreadEvent {
  return { threadId: 't1', seq, at: 1000 + seq, payload };
}

const context = { environmentId: 'env-1', threadTitle: '修复登录超时', projectRoot: '/Users/me/app' };

describe('从收件箱条目转出信号', () => {
  it('审批与提问带待办标识，能直达卡片；键用提供方的请求标识', () => {
    const approval = signalFromInboxEntry(entry());
    assert.ok(approval !== null);
    assert.equal(approval.kind, 'approval');
    assert.equal(approval.key, 'approval:t1:req-1');
    assert.equal(approval.itemId, 'inbox-1');
    assert.equal(approval.requestId, 'req-1');
    assert.equal(approval.threadTitle, '修复登录超时');
    assert.equal(signalFromInboxEntry(entry({ kind: 'question' }))?.kind, 'question');
  });

  it('没有请求标识时键退回待办标识；待审查算就绪；失败算失败', () => {
    const noRequest = signalFromInboxEntry(entry({ requestId: null, id: 'inbox-9' }));
    assert.equal(noRequest?.key, 'approval:t1:inbox-9');
    assert.equal(noRequest?.requestId, null);
    assert.equal(signalFromInboxEntry(entry({ kind: 'review' }))?.kind, 'ready');
    assert.equal(signalFromInboxEntry(entry({ kind: 'failed' }))?.kind, 'failed');
  });

  it('等待超时升级来的条目不在通知的五类之内，不通知', () => {
    assert.equal(signalFromInboxEntry(entry({ kind: 'waiting' })), null);
  });
});

describe('从线程事件转出信号', () => {
  it('就绪与「就绪但验证失败」算就绪；失败算失败；其他状态不通知', () => {
    assert.equal(signalFromThreadEvent(event(3, { type: 'thread.state', status: 'ready', reason: null }), context)?.kind, 'ready');
    assert.equal(
      signalFromThreadEvent(event(4, { type: 'thread.state', status: 'readyUnverified', reason: null }), context)?.kind,
      'ready',
    );
    const failed = signalFromThreadEvent(event(5, { type: 'thread.state', status: 'failed', reason: 'exited:1' }), context);
    assert.equal(failed?.kind, 'failed');
    assert.equal(failed?.key, 'failed:t1:5');
    assert.equal(signalFromThreadEvent(event(6, { type: 'thread.state', status: 'running', reason: null }), context), null);
    assert.equal(signalFromThreadEvent(event(7, { type: 'text.delta', text: '你好' }), context), null);
  });

  it('内核现在用的是「idle 加原因 turn:completed」表示一轮做完：也按就绪通知；别的原因下的 idle 不通知', () => {
    const done = signalFromThreadEvent(event(8, { type: 'thread.state', status: 'idle', reason: 'turn:completed' }), context);
    assert.equal(done?.kind, 'ready');
    assert.equal(done?.key, 'ready:t1:8');
    assert.equal(signalFromThreadEvent(event(9, { type: 'thread.state', status: 'idle', reason: 'session-started' }), context), null);
    assert.equal(signalFromThreadEvent(event(10, { type: 'thread.state', status: 'idle', reason: 'reclaimed:idle' }), context), null);
    assert.equal(signalFromThreadEvent(event(11, { type: 'thread.state', status: 'idle', reason: null }), context), null);
    // 新增的提示事件不是通知。
    assert.equal(signalFromThreadEvent(event(12, { type: 'notice', message: '一句提示' }), context), null);
  });

  it('限流：重置时间相同的是同一件事，键相同（FR-NTF-06）；没有重置时间时按序号区分', () => {
    const first = signalFromThreadEvent(event(8, { type: 'rate.limited', resetAt: 5000 }), context);
    const again = signalFromThreadEvent(event(9, { type: 'rate.limited', resetAt: 5000 }), context);
    assert.equal(first?.kind, 'quota');
    assert.equal(first?.key, again?.key);
    const unknown = signalFromThreadEvent(event(10, { type: 'rate.limited', resetAt: null }), context);
    assert.equal(unknown?.key, 'quota:t1:seq10');
  });

  it('审批与提问也能从线程事件来（收件箱没接上时的备选来源）', () => {
    const approval = signalFromThreadEvent(
      event(11, {
        type: 'permission.request',
        requestId: 'req-7',
        summary: '想执行 rm -rf build',
        options: [],
        command: ['rm', '-rf', 'build'],
        paths: null,
        sourceName: null,
      }),
      context,
    );
    assert.equal(approval?.kind, 'approval');
    assert.equal(approval?.key, 'approval:t1:req-7');
    // 线程事件里没有待办标识，所以不能直达卡片；摘要也不带，通知默认不含代码（FR-NTF-03）。
    assert.equal(approval?.itemId, null);
    assert.equal(approval?.summary, null);
    assert.equal(
      signalFromThreadEvent(event(12, { type: 'question', requestId: 'req-8', summary: '用哪个分支？', options: null, sourceName: null }), context)?.kind,
      'question',
    );
  });

  it('认出「这件事办完了」的事件', () => {
    const done = resolutionFromThreadEvent(
      event(13, { type: 'inbox.resolved', itemId: 'inbox-1', requestId: 'req-1', resolution: { optionId: 'allow' }, by: null }),
    );
    assert.deepEqual(done, { threadId: 't1', itemId: 'inbox-1', requestId: 'req-1' });
    assert.equal(resolutionFromThreadEvent(event(14, { type: 'text.delta', text: '好' })), null);
  });
});
