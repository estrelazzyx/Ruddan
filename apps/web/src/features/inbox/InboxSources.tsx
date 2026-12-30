import { useCallback, useEffect, useMemo, useState } from 'react';
import { TransportProviderContext, useTransport } from '../../app/transportContext.ts';
import { useTransportStatus } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import type { InboxListing, Transport } from '../../lib/transport.ts';
import { type AsyncState, useTransportCall, useTransportEvents } from '../threads/shared/hooks.ts';
import type { Source } from './aggregate.ts';
import { useInboxEnvironments } from './InboxEnvironments.tsx';

type Query = AsyncState<InboxListing> & { received: number };

function useListing(name?: string): Query & { name?: string } {
  const client = useTransport();
  const readings = useInboxEnvironments()?.readings;
  const owner = client.session ?? client;
  const query = useTransportCall('inbox.list', { includeSnoozed: true }, []);
  // 每台主机独立按修订号对账。空闲时立刻取新列表，在途时合并后续通知，避免连续事件推迟同步。
  const [wanted, setWanted] = useState<number | null>(null);
  useTransportEvents(event => {
    if (event.type === 'inbox.changed') setWanted(previous => Math.max(previous ?? 0, event.revision));
  });
  useEffect(() => {
    if (wanted === null || query.refreshing) return;
    setWanted(null);
    if (!query.data || query.data.revision < wanted) query.reload();
  }, [wanted, query.data, query.refreshing, query.reload]);
  const received = useMemo(() => Date.now(), [query.data]);
  useEffect(() => {
    if (!readings) return;
    if (query.error && query.error.code !== 'offline') readings.delete(owner);
    else if (query.data && !query.refreshing && !query.error) readings.set(owner, { data: query.data, received, name });
  }, [readings, owner, query.data, query.refreshing, query.error, received, name]);
  const reload = useCallback(() => {
    // 操作已获主机确认。若新列表还没到，切页后不能再拿操作前的内容作为离线副本。
    if (readings?.get(owner)?.data === query.data) readings.delete(owner);
    query.reload();
  }, [readings, owner, query.data, query.reload]);
  // 返回收件箱时保留原接收时刻，避免每次切页后重算主机时差、推迟恢复时间。
  const last = query.error?.code === 'offline' && client.connectionState !== 'online' && client.supports('inbox.list')
    ? readings?.get(owner) : undefined;
  return { ...query, received, name, ...last, reload };
}

/** 每个环境各自订阅、刷新和处理失败。慢连接不能阻塞已到达的内容。 */
function Reader({ report }: { report: (client: Transport, query: Query | null) => void }) {
  const client = useTransport();
  const { data, error, loading, refreshing, reload, received } = useListing();
  useEffect(() => {
    report(client, { data, error, loading, refreshing, reload, received });
  }, [client, report, data, error, loading, refreshing, reload, received]);
  useEffect(() => () => report(client, null), [client, report]);
  return null;
}

export function useInboxSources() {
  const links = useInboxEnvironments();
  const primary = useTransport();
  const status = useTransportStatus();
  const en = useLocale() === 'en';
  const environment = useTransportCall('env.status', {}, []);
  const inbox = useListing(environment.data?.name);
  const rootId = links?.directory.rootId ?? '';
  const rootName = inbox.name ?? (en ? 'Primary environment' : '主环境');
  const [queries, setQueries] = useState(new Map<Transport, Query>());
  const report = useCallback((client: Transport, query: Query | null) => {
    setQueries(previous => {
      const next = new Map(previous);
      if (query) next.set(client, query);
      else next.delete(client);
      return next;
    });
  }, []);
  const sources: Source[] = [{
    id: rootId, name: links?.hosts.length ? rootName + ' · ' + location.host : rootName,
    client: primary, linked: false, online: status === 'online' && inbox.error?.code !== 'offline',
    reload: inbox.reload, data: inbox.data, received: inbox.received,
  }];
  const pending = links?.hosts.filter(h => h.state === 'connecting') ?? [];
  const connected = links?.hosts.filter(h => (h.state === 'online' || h.state === 'offline') &&
    h.transport.session && h.transport.supports('inbox.list')) ?? [];
  const rootOffline = !!links?.hosts.length && status !== 'online' && inbox.error?.code === 'offline';
  const errors = inbox.error && !rootOffline ? [{ name: rootName, error: inbox.error, retry: inbox.reload }] : [];
  for (const host of connected) {
    const client = host.transport;
    const query = queries.get(client);
    if (!query) continue;
    const name = host.name + ' · ' + new URL(host.url).host;
    if (host.state === 'online' && query.error && !(query.refreshing && query.error.code === 'offline')) {
      errors.push({ name, error: query.error, retry: query.reload });
    }
    // 连接恢复与新列表返回之间，不能向上次同步的卡片提交操作。
    sources.push({ id: host.id, name, client, linked: true, online: host.state === 'online' && query.error?.code !== 'offline',
      data: query.data, reload: query.reload, received: query.received });
  }
  const loading = (selected: string) => {
    if (selected === rootId && selected) return inbox.loading;
    if (selected) {
      const host = links?.hosts.find(h => h.id === selected);
      return links?.loading || host?.state === 'connecting' ||
        (host?.state === 'online' && host.transport.supports('inbox.list') && (queries.get(host.transport)?.loading ?? true));
    }
    // 第一个成功响应即使是空列表也应解除等待，其余连接有各自的状态提示。
    return !sources.some(s => s.data !== null) && (inbox.loading || links?.loading || pending.length > 0 ||
      connected.some(h => h.state === 'online' && (queries.get(h.transport)?.loading ?? true)));
  };
  const readers = connected.map(host =>
    <TransportProviderContext.Provider key={JSON.stringify([host.id, host.transport.session?.id])} value={host.transport}>
      <Reader report={report} />
    </TransportProviderContext.Provider>);
  return { sources, loading, errors, readers, links, rootId, rootName, status };
}
