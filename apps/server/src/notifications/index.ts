import { RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { createNotificationEngine, NOTIFICATION_KINDS, signalFromInboxEntry, signalFromThreadEvent, type Signal } from '@marina/notify-core';
import type { AuthService } from '@marina/remote-auth';
import type { Orchestrator } from '../orchestrator/index.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { invalid, optionalText, recordOf, textOf } from '../params.ts';
import type { SettingsStore } from '../settings.ts';
import { NoticeQueue } from './queue.ts';
import { PushDelivery, type PushServices } from './push.ts';

const DAY = 86400000;

export class Notifications {
  readonly queue: NoticeQueue;
  readonly engine: ReturnType<typeof createNotificationEngine>;
  readonly push: PushDelivery;
  private readonly core: Orchestrator;
  private readonly stops: (() => void)[];
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private closed = false;

  constructor(core: Orchestrator, auth: AuthService, settings: SettingsStore, services?: PushServices) {
    this.core = core;
    this.queue = new NoticeQueue(core.store.db, core.environment.id);
    this.push = new PushDelivery(this.queue, core.environment.id, auth, settings, services);
    this.engine = createNotificationEngine({ queue: this.queue, settings: settings.get().notifications, sink: this.push,
      setTimer: (callback, ms) => setTimeout(callback, ms).unref() });
    this.stops = [
      core.onInboxChange(() => this.reconcile()),
      core.subscribe(event => {
        const payload = event.payload;
        if (payload.type === 'rate.limited') {
          const signal = signalFromThreadEvent(event, { environmentId: core.environment.id });
          if (signal && !this.queue.has(signal.key)) {
            this.record(signal);
            core.store.db.raw.prepare('UPDATE notifications SET reset_at=? WHERE id=?')
              .run(payload.resetAt ?? event.at + DAY, signal.key);
          }
        } else if (payload.type === 'thread.state') {
          // 验证、复验或证据过期均属于已有的回合，不产生另一条就绪通知。
          if (payload.reason?.startsWith('verify:')) return;
          // 临时线程没有审查卡。驱动也可能以 idle + turn:error 结束该轮。
          const ctx = { environmentId: core.environment.id };
          const signal = payload.status === 'idle' && payload.reason === 'turn:error'
            ? signalFromThreadEvent({ ...event, payload: { ...payload, status: 'failed' } }, ctx)
            : signalFromThreadEvent(event, ctx);
          if (signal && (signal.kind === 'ready' || signal.kind === 'failed')) {
            const kind = signal.kind === 'ready' ? 'review' : 'failed';
            const thread = core.getThread(event.threadId);
            const matches = thread && !thread.isArchived && thread.status === payload.status && thread.statusReason === payload.reason;
            if (matches && !core.inboxListing({ threadId: event.threadId, includeSnoozed: true }).items.some(item => item.kind === kind)) {
              this.record(signal);
            }
          }
        } else if (payload.type === 'thread.archived' || payload.type === 'turn.started') {
          core.store.db.raw.prepare("UPDATE notifications SET state='resolved', changed_at=? WHERE thread_id=? AND item_id IS NULL AND state!='resolved'")
            .run(Date.now(), event.threadId);
        }
      }),
      settings.subscribe((value, keys) => {
        if (!keys.includes('notifications')) return;
        this.engine.update(value.notifications);
        for (const kind of NOTIFICATION_KINDS) if (!value.notifications.enabled || !value.notifications.kinds[kind]) this.queue.mute(kind);
      }),
    ];
    this.reconcile();
  }

  private record(signal: Signal, silent = false) {
    if (this.queue.has(signal.key)) return;
    if (!silent && this.engine.ingest(signal) === 'queued') return;
    // 关闭提醒仍能在上线后核对待办，之后打开开关不会补发关闭期间的横幅。
    this.queue.put({ ...signal, id: signal.key, revision: 0, deliveredAt: null, state: 'pending', stateChangedAt: Date.now() });
    this.core.store.db.raw.prepare('UPDATE notifications SET muted=1 WHERE id=?').run(signal.key);
  }

  private reconcile() {
    const { items } = this.core.inboxListing({ includeSnoozed: true });
    const now = Date.now();
    this.queue.sync(new Set(items.map(item => item.id)), now);
    for (const item of items) {
      const signal = signalFromInboxEntry(item);
      if (!signal) continue;
      const snoozed = (item.snoozedUntil ?? 0) > now;
      this.record(signal, snoozed);
      if (snoozed) this.core.store.db.raw.prepare('UPDATE notifications SET muted=1 WHERE id=?').run(signal.key);
    }
    this.queue.resetQuota(now);
  }

  start() {
    if (this.timer || this.closed) return;
    const run = () => {
      void this.sweep().catch(() => console.error('[marina] 通知对账失败，稍后重试'));
    };
    run();
    this.timer = setInterval(run, 10000).unref();
  }
  async sweep() {
    if (this.closed || this.pending) return this.pending;
    this.reconcile();
    this.push.sweep();
    this.engine.prune(7 * DAY);
    this.pending = this.engine.catchUp().then(() => {}).finally(() => { this.pending = undefined; });
    await this.pending;
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const stop of this.stops) stop();
    this.engine.dispose();
    await this.push.close();
    await this.pending;
    await this.engine.flush();
  }
}

export type NotificationMethod = 'notification.list' | 'notification.ack' | 'push.status' | 'push.configure' | 'push.subscribe' | 'push.unsubscribe';
type Handlers = {
  [M in NotificationMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
};

export const notificationHandlers: Handlers = {
  'notification.list': (ctx, conn, p) => ctx.notifications.queue.page(p, conn.restrictToThread),
  'notification.ack': (ctx, conn, p) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能改变通知状态');
    const ids = recordOf(p).ids;
    if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== 'string' || id.length > 1024)) invalid('通知编号无效');
    return { changed: ctx.notifications.engine.acknowledge(ids) };
  },
  'push.status': (ctx, conn, p) => ctx.notifications.push.status(conn, optionalText(recordOf(p), 'id')),
  'push.configure': (ctx, conn, p) => ctx.notifications.push.configure(conn, recordOf(p).subject === null ? null : textOf(p, 'subject', 300)),
  'push.subscribe': (ctx, conn, p) => {
    recordOf(p);
    return ctx.notifications.push.subscribe(conn, p);
  },
  'push.unsubscribe': (ctx, conn, p) => ctx.notifications.push.remove(conn, textOf(recordOf(p), 'id')),
};
