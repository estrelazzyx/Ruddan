/**
 * 通知引擎：决定要不要通知、什么时候通知，并维护可补拉的队列。
 *
 * 一条信号进来之后的路径：
 * 1. 总开关关着、或这一类被关掉：不通知，也不进队列。
 * 2. 同一个 key 已经在队列里：是同一件事的重发，丢弃（FR-NTF-06）。
 * 3. 进队列（FR-NTF-11：需要人介入的事件在服务端保留，客户端上线后按队列对账）。
 * 4. 归入这一类的合并窗口。紧急类别（审批、提问）的第一条立刻发出，其余等窗口结束；
 *    其他类别一律等窗口结束。窗口结束时把还欠用户动作的记录合成一条发出（FR-NTF-09）。
 * 5. 免打扰时段不出声：窗口顺延到免打扰结束（FR-NTF-06）。
 */
import {
  CATCH_UP_MAX_AGE_MS,
  DEFAULT_LABELS,
  DEFAULT_NOTIFICATION_SETTINGS,
  DEFAULT_URGENT_KINDS,
  MERGE_WINDOW_MS,
} from './defaults.ts';
import { renderContent } from './content.ts';
import { isQuietHours, quietHoursEnd } from './quiet-hours.ts';
import type {
  NotificationContent,
  NotificationKind,
  NotificationLabels,
  NotificationQueue,
  NotificationRecord,
  NotificationSettings,
  NotificationSettingsPatch,
  Signal,
  Sink,
  TimerClearer,
  TimerSetter,
} from './types.ts';

export type IngestResult =
  /** 进了队列，会按规则通知。 */
  | 'queued'
  /** 同一件事已经记过。 */
  | 'duplicate'
  /** 总开关关着。 */
  | 'disabled'
  /** 这一类被关掉。 */
  | 'kind_off';

export interface EngineOptions {
  queue: NotificationQueue;
  /** 不给就只记队列、不发送。 */
  sink?: Sink | null;
  settings?: NotificationSettingsPatch;
  labels?: NotificationLabels;
  /** 合并窗口，默认 60 秒（FR-NTF-09）。 */
  mergeWindowMs?: number;
  /** 第一条立刻发出的类别。默认审批与提问。 */
  urgentKinds?: readonly NotificationKind[];
  /** 补发时最多回看多久，默认 24 小时（FR-NTF-10）。 */
  catchUpMaxAgeMs?: number;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
  /** 免打扰按哪个时区算（IANA 名称）。不给就是主机的本地时间。 */
  timeZone?: string;
}

export interface ResolveInput {
  threadId: string;
  /** 收件箱条目的标识。 */
  itemIds?: readonly string[];
  /** 提供方那边的请求标识。 */
  requestIds?: readonly string[];
  /**
   * 明确要求把这个线程所有没解决的记录都标成已解决（例如线程被归档）。
   * 不给任何标识、也不给 all 时什么都不做：宁可多留一条，也不悄悄清空。
   */
  all?: boolean;
}

export interface NotificationEngine {
  /** 一件值得通知的事发生了。 */
  ingest(signal: Signal): IngestResult;
  /** 事情办完了（审批已答复等）。返回标成已解决的条数。 */
  resolve(input: ResolveInput): number;
  /** 客户端确认收到，但事情还没办。返回改动的条数。 */
  acknowledge(ids: readonly string[]): number;
  /** 客户端对账用：按游标拉队列。 */
  list(input?: { after?: number; limit?: number }): { records: NotificationRecord[]; revision: number; hasMore: boolean };
  /** 还没解决的记录。 */
  pending(): NotificationRecord[];
  /**
   * 补发（FR-NTF-10）：把从没成功发出去过、且不在合并窗口里的记录，按类别各合成一条发出。
   * 服务端启动时、网络恢复时调用。返回发出去的条数。
   */
  catchUp(input?: { maxAgeMs?: number }): Promise<number>;
  /** 改设置，可以只给一部分。总开关关上时，正在合并的窗口直接作废。 */
  update(patch: NotificationSettingsPatch): void;
  settings(): NotificationSettings;
  /** 清掉早就已解决的旧记录（至少解决了 maxAgeMs 这么久）。 */
  prune(maxAgeMs: number): void;
  /** 立刻结束所有合并窗口并发出其中还欠动作的记录，等所有发送结束。 */
  flush(): Promise<void>;
  /** 正在合并的窗口，给诊断用。 */
  openBatches(): Array<{ kind: NotificationKind; count: number; closesAt: number }>;
  onDeliver(listener: (content: NotificationContent, records: NotificationRecord[]) => void): () => void;
  onError(listener: (error: unknown, content: NotificationContent) => void): () => void;
  lastError(): unknown;
  /** 不再发送。队列原样保留，下次启动时由 catchUp 接着补发。 */
  dispose(): void;
}

interface Batch {
  kind: NotificationKind;
  /** 这一批里的记录，按到达顺序。 */
  ids: string[];
  /** 第一条记录的前一个位置。 */
  afterCursor: number;
  /** 最初的一分钟合并窗口到期时间，不受免打扰设置变化影响。 */
  mergeEnd: number;
  closesAt: number;
  timer: unknown;
  /** 紧急类别的第一条已经试过立刻发出（不论成败）：后面进来的都等窗口结束。 */
  attemptedImmediate: boolean;
  /** 已经确认送到的记录。窗口结束时只发其余的，首发失败的也在这里重发。 */
  delivered: Set<string>;
  /** 立刻发出的那一次结束（成败都算）之后才结束。关窗口前先等它，才知道哪些真的送到了。 */
  inFlight: Promise<void>;
}

/** 把一部分设置补全。嵌套的两项逐键合并。 */
export function resolveSettings(patch?: NotificationSettingsPatch): NotificationSettings {
  const base = DEFAULT_NOTIFICATION_SETTINGS;
  return {
    enabled: patch?.enabled ?? base.enabled,
    kinds: { ...base.kinds, ...patch?.kinds },
    privacyMode: patch?.privacyMode ?? base.privacyMode,
    quietHours: { ...base.quietHours, ...patch?.quietHours },
  };
}

export function createNotificationEngine(options: EngineOptions): NotificationEngine {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const queue = options.queue;
  const sink = options.sink ?? null;
  const labels = options.labels ?? DEFAULT_LABELS;
  const mergeWindowMs = options.mergeWindowMs ?? MERGE_WINDOW_MS;
  const urgent = new Set<NotificationKind>(options.urgentKinds ?? DEFAULT_URGENT_KINDS);
  const catchUpMaxAgeMs = options.catchUpMaxAgeMs ?? CATCH_UP_MAX_AGE_MS;
  let settings = resolveSettings(options.settings);

  const batches = new Map<NotificationKind, Batch>();
  const sending = new Set<string>();
  const batchIds = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  const deliverListeners = new Set<(content: NotificationContent, records: NotificationRecord[]) => void>();
  const errorListeners = new Set<(error: unknown, content: NotificationContent) => void>();
  let lastError: unknown = null;

  const quiet = (at: number): boolean => isQuietHours(at, settings.quietHours, options.timeZone);

  function cancel(batch: Batch): void {
    if (batch.timer !== undefined) clearTimer(batch.timer);
    batch.timer = undefined;
  }

  /** 作废一个窗口：不发送，记录留在队列里。 */
  function drop(batch: Batch): void {
    cancel(batch);
    for (const id of batch.ids) batchIds.delete(id);
    if (batches.get(batch.kind) === batch) batches.delete(batch.kind);
  }

  /** 发一批。成功时记下送达时间，返回送到的记录标识；发不出去或没有可发的返回空数组。 */
  function deliver(kind: NotificationKind, ids: readonly string[], afterCursor: number): Promise<string[]> {
    const run = async (): Promise<string[]> => {
      // 已经不欠用户动作的记录不再提醒：可能在合并期间已经从别的设备处理掉了。
      const records = ids
        .map((id) => queue.get(id))
        .filter((record): record is NotificationRecord => record !== null && record.state === 'pending' &&
          record.deliveredAt === null && !sending.has(record.id));
      if (records.length === 0 || sink === null || !settings.enabled || !settings.kinds[kind] || quiet(now())) return [];
      const content = renderContent({
        kind,
        records,
        afterCursor,
        // 以发出那一刻的设置为准。
        privacyMode: settings.privacyMode,
        labels,
      });
      try {
        for (const record of records) sending.add(record.id);
        await sink.deliver(content, records.map(record => record.revision));
      } catch (error) {
        // 发不出去不影响队列：客户端上线后按队列对账（FR-NTF-11）。
        lastError = error;
        for (const listener of errorListeners) listener(error, content);
        return [];
      } finally {
        for (const record of records) sending.delete(record.id);
      }
      const at = now();
      for (const record of records) {
        // 只改送达时间，不拿发送前读到的旧记录整条写回：期间这条记录可能已经被答复。
        const fresh = queue.get(record.id);
        if (fresh !== null) queue.put({ ...fresh, deliveredAt: at });
      }
      for (const listener of deliverListeners) listener(content, records);
      return records.map((record) => record.id);
    };
    const promise = run().finally(() => {
      inFlight.delete(promise);
    });
    inFlight.add(promise);
    return promise;
  }

  /** 把一次发送登记为在途：flush 会等它，发送器抛出的意外也不会变成没人接的拒绝。 */
  function track<T>(promise: Promise<T>): Promise<T> {
    inFlight.add(promise);
    promise.catch(() => {}).then(() => {
      inFlight.delete(promise);
    });
    return promise;
  }

  function close(batch: Batch): Promise<string[]> {
    cancel(batch);
    batches.delete(batch.kind);
    for (const id of batch.ids) batchIds.delete(id);
    // 先等立刻发出的那一次返回，再决定还剩哪些没送到：首发成功的不再发，首发失败的连同其余的一起重发。
    return track(
      batch.inFlight.then(() =>
        deliver(batch.kind, batch.ids.filter((id) => !batch.delivered.has(id)), batch.afterCursor),
      ),
    );
  }

  function onWindowEnd(batch: Batch): void {
    batch.timer = undefined;
    // 可能已经被作废或提前结束了。
    if (batches.get(batch.kind) !== batch) return;
    const at = now();
    if (quiet(at)) {
      // 免打扰期间不出声：顺延到免打扰结束，届时合成一条。
      batch.closesAt = quietHoursEnd(at, settings.quietHours, options.timeZone) ?? at;
      batch.timer = setTimer(() => onWindowEnd(batch), Math.max(0, batch.closesAt - at));
      return;
    }
    void close(batch);
  }

  function openBatch(kind: NotificationKind, afterCursor: number, at: number): Batch {
    const batch: Batch = {
      kind,
      ids: [],
      afterCursor,
      mergeEnd: at + mergeWindowMs,
      closesAt: at + mergeWindowMs,
      timer: undefined,
      attemptedImmediate: false,
      delivered: new Set(),
      inFlight: Promise.resolve(),
    };
    batches.set(kind, batch);
    batch.timer = setTimer(() => onWindowEnd(batch), mergeWindowMs);
    return batch;
  }

  function ingest(signal: Signal): IngestResult {
    if (!settings.enabled) return 'disabled';
    if (!settings.kinds[signal.kind]) return 'kind_off';
    if (queue.has(signal.key)) return 'duplicate';
    const at = now();
    const stored = queue.put({
      id: signal.key,
      kind: signal.kind,
      threadId: signal.threadId,
      itemId: signal.itemId,
      requestId: signal.requestId,
      environmentId: signal.environmentId,
      at: signal.at,
      threadTitle: signal.threadTitle,
      projectRoot: signal.projectRoot,
      summary: signal.summary,
      state: 'pending',
      stateChangedAt: at,
      deliveredAt: null,
      revision: 0,
    });
    let batch = batches.get(signal.kind);
    if (batch === undefined) batch = openBatch(signal.kind, stored.revision - 1, at);
    batch.ids.push(stored.id);
    batchIds.add(stored.id);
    // 紧急类别的第一条不等窗口：验收是 3 秒内收到（FR-NTF-01）。免打扰期间照旧等窗口。
    if (urgent.has(signal.kind) && !batch.attemptedImmediate && !quiet(at)) {
      batch.attemptedImmediate = true;
      batch.inFlight = deliver(signal.kind, [stored.id], batch.afterCursor).then((deliveredIds) => {
        // 紧急首发失败后立即允许对账重试，后续同类事件仍按原窗口合并。
        if (!deliveredIds.length) batchIds.delete(stored.id);
        for (const id of deliveredIds) batch.delivered.add(id);
      });
    }
    return 'queued';
  }

  async function catchUp(input: { maxAgeMs?: number } = {}): Promise<number> {
    const at = now();
    if (!settings.enabled || quiet(at)) return 0;
    const maxAgeMs = input.maxAgeMs ?? catchUpMaxAgeMs;
    const groups = new Map<NotificationKind, NotificationRecord[]>();
    for (const record of queue.listUnresolved()) {
      // 发出去过的不算漏掉；还坐在合并窗口里的由窗口负责；这一类被关掉的不补。
      if (record.state !== 'pending' || record.deliveredAt !== null || batchIds.has(record.id) || at - record.at > maxAgeMs) continue;
      if (!settings.kinds[record.kind]) continue;
      const group = groups.get(record.kind);
      if (group === undefined) groups.set(record.kind, [record]);
      else group.push(record);
    }
    let sent = 0;
    for (const [kind, records] of groups) {
      const afterCursor = Math.min(...records.map((record) => record.revision)) - 1;
      sent += (await deliver(kind, records.map((record) => record.id), afterCursor)).length;
    }
    return sent;
  }

  return {
    ingest,
    resolve(input) {
      const itemIds = input.itemIds ?? [];
      const requestIds = input.requestIds ?? [];
      const at = now();
      let count = 0;
      for (const record of queue.listUnresolved()) {
        if (record.threadId !== input.threadId) continue;
        const hit =
          input.all === true ||
          (record.itemId !== null && itemIds.includes(record.itemId)) ||
          (record.requestId !== null && requestIds.includes(record.requestId));
        if (!hit) continue;
        queue.put({ ...record, state: 'resolved', stateChangedAt: at });
        count += 1;
      }
      return count;
    },
    acknowledge(ids) {
      const at = now();
      let count = 0;
      for (const id of ids) {
        const record = queue.get(id);
        if (record === null || record.state !== 'pending') continue;
        queue.put({ ...record, state: 'acknowledged', stateChangedAt: at });
        count += 1;
      }
      return count;
    },
    list(input = {}) {
      const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 100)), 500);
      const page = queue.listAfter(input.after ?? 0, limit + 1);
      const hasMore = page.length > limit;
      return { records: hasMore ? page.slice(0, limit) : page, revision: queue.revision(), hasMore };
    },
    pending: () => queue.listUnresolved(),
    catchUp,
    update(patch) {
      settings = resolveSettings({ ...settings, ...patch, kinds: { ...settings.kinds, ...patch.kinds },
        quietHours: { ...settings.quietHours, ...patch.quietHours } });
      // 一键关闭（FR-NTF-08）：正在合并的内容不再发出，队列原样保留。
      for (const batch of [...batches.values()]) {
        if (!settings.enabled || !settings.kinds[batch.kind]) drop(batch);
        else if (patch.quietHours && batch.mergeEnd <= now()) {
          cancel(batch);
          onWindowEnd(batch);
        }
      }
    },
    settings: () => ({ ...settings, kinds: { ...settings.kinds }, quietHours: { ...settings.quietHours } }),
    prune(maxAgeMs) {
      queue.prune(now() - maxAgeMs);
    },
    async flush() {
      for (const batch of [...batches.values()]) void close(batch);
      // 关窗口可能要先等立刻发出的那一次返回，之后才会开始下一次发送，所以反复等到没有在途的。
      while (inFlight.size > 0) await Promise.all([...inFlight]);
    },
    openBatches: () =>
      [...batches.values()].map((batch) => ({ kind: batch.kind, count: batch.ids.length, closesAt: batch.closesAt })),
    onDeliver(listener) {
      deliverListeners.add(listener);
      return () => {
        deliverListeners.delete(listener);
      };
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },
    lastError: () => lastError,
    dispose() {
      for (const batch of [...batches.values()]) drop(batch);
    },
  };
}
