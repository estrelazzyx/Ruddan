/**
 * 线程与收件箱共用的 React 钩子：取数、订阅事件、节流刷新、当前时间、媒体查询。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useTransport } from '../../../app/transportContext.ts';
import { mergeEvents, subscribeFeed } from './feed.ts';
import {
  TransportError,
  type ThreadEvent,
  type ThreadSync,
  type Transport,
  type TransportEvent,
  type TransportMethodName,
  type TransportParams,
  type TransportResult,
} from '../../../lib/transport.ts';

/** 不是 TransportError 的失败（比如网络断了）统一包一层，界面上只认一种错误类型。 */
export function toTransportError(error: unknown): TransportError {
  if (error instanceof TransportError) return error;
  return new TransportError('unknown', error instanceof Error ? error.message : String(error));
}

export interface AsyncState<T> {
  /** 第一次取数完成之前为 null。 */
  data: T | null;
  error: TransportError | null;
  loading: boolean;
  /** 正在后台重新取数（此时 data 仍然可用）。 */
  refreshing: boolean;
  reload: () => void;
}

type ReadDependency = string | number | boolean | null | undefined;

// 同名线程只在原连接和原会话内复用。参数对象可以每次重建，真正改变读取范围的是 deps 的值。
function useReadKey(transport: Transport, method: TransportMethodName, deps: readonly ReadDependency[]) {
  const environment = 'environmentId' in transport ? transport.environmentId : null;
  const session = transport.session;
  // JSON 默认会把 undefined 和非有限数字都写成 null。用不同形状保留逐项比较的语义。
  const values = deps.map(value => value === undefined ? [] :
    typeof value === 'number' ? [Object.is(value, -0) ? '-0' : String(value)] : value);
  // 主机可以保留同一会话编号并收窄权限。只比较授权内容，不依赖列表引用或排列顺序。
  const scope = JSON.stringify([environment, session?.id, session?.kind, session?.revokedAt,
    session?.guestThreadId, session?.scopes?.slice().sort(), method, values]);
  return useMemo(() => ({ transport, scope }), [transport, scope]);
}

/**
 * 调用一个方法并保存结果。deps 里的值变了就重新取数（旧数据不再显示）；
 * reload() 重新取数但保留旧数据，适合收到事件后刷新。
 * params 只在取数那一刻读最新值，不会因为对象是新造就反复取数。
 */
export function useTransportCall<M extends TransportMethodName>(
  method: M,
  params: TransportParams<M>,
  deps: readonly ReadDependency[],
  enabled = true,
): AsyncState<TransportResult<M>> {
  const transport = useTransport();
  const latestParams = useEffectEvent(() => params);
  const signature = useReadKey(transport, method, [enabled, ...deps]);

  const [state, setState] = useState<{
    signature: typeof signature | null;
    data: TransportResult<M> | null;
    error: TransportError | null;
    refreshing: boolean;
  }>({ signature: null, data: null, error: null, refreshing: true });

  const [nonce, setNonce] = useState(0);
  const reload = useCallback(() => setNonce((value) => value + 1), []);
  useEffect(() => transport.subscribe((event) => {
    if (event.type === 'connection.health' && event.state === 'online') reload();
  }), [transport, reload]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setState((previous) => ({ ...previous, refreshing: true }));
    transport.call(method, latestParams()).then(
      (data) => {
        if (alive) setState({ signature, data, error: null, refreshing: false });
      },
      (error: unknown) => {
        if (!alive) return;
        const issue = toTransportError(error);
        // 断网时保留当前线程与待办，避免卸载已订阅的消息流或丢失卡片草稿。
        setState(previous => ({
          signature, error: issue, refreshing: false,
          data: (method === 'thread.get' || method === 'inbox.list') && issue.code === 'offline' && previous.signature === signature
            ? previous.data : null,
        }));
      },
    );
    return () => {
      alive = false;
    };
  }, [transport, method, nonce, enabled, signature]);

  if (!enabled) return { data: null, error: null, loading: false, refreshing: false, reload };
  const current = state.signature === signature;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: !current || (state.data === null && state.error === null),
    refreshing: current && state.refreshing,
    reload,
  };
}

/** 订阅全部事件，交给 handler 自己筛。handler 始终用最新的一次渲染里的那个。 */
export function useTransportEvents(handler: (event: TransportEvent) => void): void {
  const transport = useTransport();
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  useEffect(() => transport.subscribe((event) => latest.current(event)), [transport]);
}

/** 短时间内多次调用只执行最后一次。流式输出会连发很多事件，刷新列表时用。 */
export function useDebouncedCallback<A extends unknown[]>(fn: (...args: A) => void, delayMs: number): (...args: A) => void {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const debounced = useMemo(
    () =>
      (...args: A): void => {
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          timer.current = null;
          latest.current(...args);
        }, delayMs);
      },
    [delayMs],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return debounced;
}

/** 当前时间，每隔一段时间更新一次。用来显示“已等待多久”。 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = (): void => setMatches(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** 手机宽度的布局。 */
/** 工作区可在小窗口显示项目栏。弹窗、表格等仍按各自可用空间排版。 */
export const usePhoneLayout = (): boolean => useMediaQuery('(max-width: 639px)');
export const useIsNarrow = (): boolean => useMediaQuery('(max-width: 760px)');
/** 触屏：软键盘上的回车用来换行，发送走按钮。 */
export const useIsTouch = (): boolean => useMediaQuery('(pointer: coarse)');

const HISTORY_PAGE = 200;

export interface ThreadFeed {
  /** 只作本地身份比对，切换连接、权限或对话后失效。 */
  readScope?: object;
  loadingOlder?: boolean;
  sync: ThreadSync;
  resync: () => void;
  events: ThreadEvent[];
  hasMore: boolean;
  loading: boolean;
  error: TransportError | null;
  loadOlder: () => void;
}

/**
 * 一个线程的事件流：先取历史，再把实时到达的事件按序号并进来。
 * 序号是线程内单调递增的，所以同一条事件重复到达也只会出现一次。
 */
export function useThreadFeed(threadId: string, lastSeq: number | undefined): ThreadFeed {
  const transport = useTransport();
  const source = useReadKey(transport, 'thread.history', [threadId]);
  const [state, setState] = useState<{
    source: typeof source | null;
    events: ThreadEvent[];
    hasMore: boolean;
    loading: boolean;
    error: TransportError | null;
  }>({ source: null, events: [], hasMore: false, loading: true, error: null });
  const load = useRef<() => void>(() => {});
  const ready = lastSeq !== undefined;
  const current = ready && state.source === source;
  // 订阅只在建立或重试时截取游标，后续序号变化由事件流接手。
  const initialCursor = useEffectEvent(() => lastSeq);
  const [sync, setSync] = useState<ThreadSync>('live');
  const [retry, setRetry] = useState(0);
  useTransportEvents((event) => {
    if (current && event.type === 'connection.health' && event.state === 'online' && state.error) {
      if (state.events.length) load.current();
      else setRetry((value) => value + 1);
    }
  });

  useEffect(() => {
    const cursor = initialCursor();
    if (!ready || cursor === undefined) return;
    let alive = true;
    let fetching = false;
    let beforeSeq = cursor + 1;
    const merge = (events: ThreadEvent[], historical: boolean) => {
      const hasMore = beforeSeq > 1;
      setState((previous) => {
        if (previous.source !== source) return previous;
        return { ...previous, events: mergeEvents(previous.events, events),
          ...(historical ? { hasMore, loading: false, error: null } : {}) };
      });
    };
    setState({ source, events: [], hasMore: false, loading: true, error: null });
    setSync('live');
    const unsubscribe = subscribeFeed(transport, threadId, events => merge(events, false), setSync);
    const stop = transport.watchThread?.(threadId, cursor);
    const read = async () => {
      if (fetching || !alive) return;
      if (beforeSeq <= 1) { merge([], true); return; }
      fetching = true;
      const fromSeq = Math.max(1, beforeSeq - HISTORY_PAGE);
      try {
        const result = await transport.call('thread.history', { threadId, fromSeq, limit: beforeSeq - fromSeq });
        if (!alive) return;
        beforeSeq = fromSeq;
        merge(result.events, true);
      } catch (error) {
        if (alive) setState((previous) => ({ ...previous, loading: false, error: toTransportError(error) }));
      } finally { fetching = false; }
    };
    load.current = () => {
      if (!alive || fetching) return;
      setState(previous => previous.source === source ? { ...previous, loading: true, error: null } : previous);
      void read();
    };
    void read();
    return () => { alive = false; unsubscribe(); stop?.(); };
  }, [transport, threadId, ready, retry, source]);

  return {
    readScope: source,
    loadingOlder: current && state.loading && state.events.length > 0,
    sync: current ? sync : 'live',
    resync: () => transport.resyncThread?.(threadId),
    events: current ? state.events : [],
    hasMore: current && state.hasMore,
    loading: !current || (state.loading && state.events.length === 0),
    error: current ? state.error : null,
    loadOlder: () => load.current(),
  };
}
