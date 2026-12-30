/**
 * 启动时的恢复（§7.2 可靠性、FR-THR-07、FR-PRV-06）。
 */
import type { EventEnvelope } from '@marina/contracts';
import { deliveryEvents } from '../delivery.ts';
import type { Effect } from '../store.ts';
import { Sink, closeOpenRequests, type Core } from './core.ts';
import { closeTools } from './tool-lifecycle.ts';
import { closeBackground, pendingBackground } from './background.ts';

/**
 * 重启时先将运行中的线程标为已恢复。独立宿主确认会话仍存活后再切回运行中。
 * 这些线程上没执行的副作用一律作废，不重放——重放一条不知道送没送到的指令，比让它明确失败更危险。
 */
export function recoverThreads(core: Core): EventEnvelope[] {
  const committed: EventEnvelope[] = [];
  const background = pendingBackground(core.store.db);
  const pending = new Set(core.store.db.raw.prepare(
    'SELECT DISTINCT stream_id FROM activity_calls WHERE pending_id IS NOT NULL'
  ).all().map(row => String(row.stream_id)));

  for (const thread of core.store.listThreads({ includeArchived: true })) {
    const active = thread.status === 'running' || (thread.status === 'waiting' && !core.waits.durable(thread));
    if (!active && !pending.has(thread.id) && !background.has(thread.id)) continue;
    core.store.transaction((tx) => {
      const sink = new Sink(tx, core.now());
      closeTools(core.store.db, thread.id, sink, 'recovered');
      closeBackground(core.store.db, thread.id, sink, 'all');
      if (thread.statusReason === 'background:running') sink.setState(thread.id, 'idle', 'background:incomplete');
      if (!active) { committed.push(...sink.committed); return; }
      closeOpenRequests(tx, thread.id, 'recovered', sink);
      core.modules.permissions.cancelOpen(thread.id, 'recovered');
      core.modules.inbox.resolveThread(thread.id, 'recovered');
      // 崩溃时可能正卡在回合结束后的检查点上，闸门留着会让之后的追问永远送不出去。
      core.modules.threads.queue.release(thread.id, 'checkpoint');
      tx.updateThreadState(thread.id, 'idle', 'recovered', sink.at);
      sink.add(thread.id, { type: 'thread.state', status: 'idle', reason: 'recovered' });
      committed.push(...sink.committed);
    });
  }

  core.store.transaction((tx) => {
    const at = core.now();
    for (const effect of core.store.listPendingEffects()) {
      tx.updateEffect(effect.id, 'voided', '服务重启，原指令的执行情况未知，作废且不重放');
      const message = `服务重启，无法确认这条指令是否送达，未自动重发：${describeEffect(effect.effect)}`;
      committed.push(tx.appendEvent(effect.threadId, { type: 'error', message }, at));
      for (const event of deliveryEvents(effect.effect, { state: 'unconfirmed', detail: message })) {
        committed.push(tx.appendEvent(effect.threadId, event, at));
      }
    }
  });

  return committed;
}

function describeEffect(effect: Effect): string {
  switch (effect.type) {
    case 'startTerminal':
      return '打开通用终端';
    case 'send':
      return `输入“${effect.text.slice(0, 60)}${effect.text.length > 60 ? '…' : ''}”`;
    case 'respond':
      return '对一条待办的答复';
    case 'interrupt':
      return '中断指令';
    case 'resize':
      return '调整终端大小';
    case 'setMode':
      return '切换运行模式';
    case 'kill':
      return '结束会话';
  }
}
