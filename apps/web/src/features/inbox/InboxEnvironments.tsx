import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { TransportProviderContext, useTransport } from '../../app/transportContext.ts';
import { useLocale } from '../../lib/i18n/index.ts';
import { environmentTarget } from '../../lib/environment-target.ts';
import { DetailEnvironment, Link, useLocation } from '../../lib/router.ts';
import type { InboxListing, Transport } from '../../lib/transport.ts';
import { WithoutOffline } from '../offline/Offline.tsx';
import { hostDirectory, type HostDirectory, type HostSnapshot } from './linked-hosts.ts';

// 只在当前标签页、当前授权内保留每条连接的最后一次读取。重配、刷新或退出时不沿用。
type LastRead = { data: InboxListing; received: number; name?: string };
type Readings = WeakMap<NonNullable<Transport['session']> | Transport, LastRead>;
const Context = createContext<(HostSnapshot & { directory: HostDirectory; readings: Readings }) | null>(null);
export const useInboxEnvironments = () => useContext(Context);

export function InboxEnvironments({ rootId, rootSession, url, children }: {
  rootId: string; rootSession: string | null; url: string; children: ReactNode;
}) {
  const [directory] = useState(() => hostDirectory(rootId, rootSession, url));
  const [readings] = useState<Readings>(() => new WeakMap());
  const snapshot = useSyncExternalStore(directory.subscribe, directory.getSnapshot);
  const primary = useTransport();
  const multi = snapshot.hosts.length > 0;
  useEffect(() => directory.open(), [directory]);
  useEffect(() => {
    // 失效的连接会留在管理区供移除，不能因此继续保留它读过的内容。
    for (const { state, transport } of snapshot.hosts) {
      if (state === 'revoked' || state === 'blocked') readings.delete(transport.session ?? transport);
    }
  }, [readings, snapshot.hosts]);
  useEffect(() => {
    if (!multi) return;
    // 主站断开时仍可首次查看其他在线主机。只准备页面资源，不读取规则、通知或文件。
    const prepare = () => {
      void import('../notifications/NotificationCenter.tsx').catch(() => {});
      void import('../settings/SettingsPanels.tsx').catch(() => {});
      void import('../settings/EnvironmentRules.tsx').catch(() => {});
      void import('../review/package/ReviewPage.tsx').catch(() => {});
      void import('../review/queue/ReviewQueuePage.tsx').catch(() => {});
    };
    prepare();
    return primary.subscribe(event => {
      if (event.type === 'connection.health' && event.state === 'online') prepare();
    });
  }, [multi, primary]);
  return <Context.Provider value={{ ...snapshot, directory, readings }}>{children}</Context.Provider>;
}

/** 只允许通过已配对的环境 ID 选择连接。找不到来源时绝不退回主连接查询同名线程。 */
export function InboxDetail({ children }: { children: ReactNode }) {
  const { query } = useLocation();
  const links = useInboxEnvironments();
  const en = useLocale() === 'en';
  const id = environmentTarget(query);
  if (id === '') return <section className="m-page" data-target-unavailable>
    <p role="status">{en ? 'This link needs a single source environment.' : '这条链接需要指定唯一的来源环境。'}</p>
    <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
  </section>;
  if (id === null) return <>{children}</>;
  // 从主环境的专属待办进入，也应返回该环境。仍沿用原本的连接和离线能力。
  if (id === links?.directory.rootId) return links.hosts.length
    ? <DetailEnvironment.Provider value={id}>{children}</DetailEnvironment.Provider>
    : <>{children}</>;
  const host = links?.hosts.find(item => item.id === id);
  const waiting = links?.loading || host?.state === 'connecting';
  if (!host || !host.transport.session || (host.state !== 'online' && host.state !== 'offline')) {
    return <section className="m-page">
      <p role="status">{waiting ? (en ? 'Connecting to the environment…' : '正在连接来源环境…') :
        en ? 'This environment is unavailable. Check its connection in the inbox.' : '来源环境不可用，请在收件箱检查环境连接。'}</p>
      <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
    </section>;
  }
  return <TransportProviderContext.Provider key={JSON.stringify([id, host.transport.session.id])} value={host.transport}>
    <WithoutOffline>
      <DetailEnvironment.Provider value={id}>
        <div className="m-inbox-source">
          <Link to="/inbox">{en ? 'All inbox items' : '全部待办'}</Link>
          <bdi>{host.name} · {new URL(host.url).host}</bdi>
          {host.state === 'offline' && <span role="status">{en ? 'Offline' : '已离线'}</span>}
        </div>
        {children}
      </DetailEnvironment.Provider>
    </WithoutOffline>
  </TransportProviderContext.Provider>;
}
