/**
 * 「共享与访问」页（FR-RMT-04、05、09、10、12、19）：配对新设备、批准待审批的设备、
 * 逐台调整权限、取消配对、断开会话、只读访客链接。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import { Button, EmptyState } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { environmentTarget } from '../../lib/environment-target.ts';
import { SectionNav, SectionPanel } from '../../app/shell/SectionNav.tsx';
import { Icon } from '../../app/shell/Icon.tsx';
import { settingsMessages } from '../settings/messages.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { ConnectionHelp } from '../diagnostics/ConnectionHelp.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { useNow, useTransportCall, useTransportEvents } from '../threads/shared/hooks.ts';
import { DeviceList } from './DeviceList.tsx';
import { pairingMessages } from './messages.ts';
import { PairNewDevice } from './PairNewDevice.tsx';
import { SessionList } from './SessionList.tsx';
import { baseFromLocation, parseBase } from './scopes.ts';
import { usePairingAction } from './shared.tsx';
import './pairing.css';

const POLL_MS = 5000;

function initialBase(): string {
  const found = baseFromLocation(typeof window === 'undefined' ? '' : window.location.href);
  // 从回环地址打开的页面，它的地址别的设备用不了：留空，等服务端给出可用的地址。
  return found && !found.loopback ? found.base : '';
}

/**
 * 设备与会话的变化（另一台设备兑换了配对码、会话闲置到期）服务端不会主动通知，
 * 所以页面在前台且连着的时候定时重新取一次；从后台回来时立刻取一次。
 * 有操作在进行时先不打扰，免得操作之前发出的那一次取数把操作之后的结果盖掉。
 */
function useSessionPolling(enabled: boolean, busy: boolean, poll: () => void, resume: readonly (() => void)[]): void {
  const transport = useTransport();
  const busyRef = useRef(busy);
  const pollRef = useRef(poll);
  const resumeRef = useRef(resume);
  useEffect(() => {
    busyRef.current = busy;
    pollRef.current = poll;
    resumeRef.current = resume;
  });
  useEffect(() => {
    if (!enabled) return;
    let online = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = (): void => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const start = (): void => {
      if (timer !== null || !online || document.visibilityState !== 'visible') return;
      timer = setInterval(() => {
        if (!busyRef.current) pollRef.current();
      }, POLL_MS);
    };
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') { stop(); return; }
      if (online) for (const reload of resumeRef.current) reload();
      start();
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    const unsubscribe = transport.subscribe((event) => {
      if (event.type !== 'connection.health') return;
      online = event.state === 'online';
      if (online) start(); else stop();
    });
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe();
    };
  }, [transport, enabled]);
}

export default function PairingPage(): JSX.Element {
  const t = useT();
  const target = environmentTarget(useLocation().query);
  const links = useInboxEnvironments();
  if (target !== null && (!target || target !== links?.directory.rootId)) {
    return <div className="m-page" data-target-unavailable>
      <header className="m-page-head"><h1>{t(pairingMessages, 'title')}</h1></header>
      <p role="status">{t(pairingMessages, 'wrongTarget')}</p>
      <Link to="/settings">{t(pairingMessages, 'backToSettings')}</Link>
    </div>;
  }
  return <CurrentPairing />;
}

function CurrentPairing(): JSX.Element {
  const english = useLocale() === 'en';
  const t = useT();
  const transport = useTransport();
  const now = useNow(15_000);
  const env = useTransportCall('env.status', {}, []);
  const list = useTransportCall('session.list', {}, []);
  const threads = useTransportCall('thread.list', { includeArchived: false }, []);
  const { busy, run } = usePairingAction();
  // 真实传输在收到服务端的第一次 hello 之前，还不知道它接了哪些方法；演示打桩一开始就知道。
  const [online, setOnline] = useState(transport.kind !== 'live' || transport.connectionState === 'online');
  useTransportEvents((event) => {
    if (event.type === 'connection.health') setOnline(event.state === 'online');
  });
  const supported = transport.supports('session.list');
  const [baseUrl, setBaseUrl] = useState(initialBase);
  // 用的人亲手改过起始地址之后，就不再拿服务端给的地址去覆盖它。
  const chosen = useRef(baseUrl !== '');
  useEffect(() => {
    if (chosen.current || !env.data) return;
    const first = (env.data.remote?.urls ?? []).find((url) => parseBase(url) !== null);
    if (first === undefined) return;
    chosen.current = true;
    setBaseUrl(parseBase(first)?.toString() ?? '');
  }, [env.data]);
  const changeBase = (value: string): void => {
    chosen.current = true;
    setBaseUrl(value);
  };
  useSessionPolling(supported, busy, list.reload, [list.reload, threads.reload]);

  if (!supported) {
    return (
      <div className="m-page m-pair m-manage">
        <Link className="m-jump-back" to="/settings"><Icon name="back" size={15} />{t(settingsMessages, 'batchBack')}</Link>
        <header className="m-page-head">
          <h1>{t(pairingMessages, 'title')}</h1>
        </header>
        <EmptyState title={t(pairingMessages, online ? 'unsupported' : 'loading')} />
        {!online && <ConnectionHelp />}
      </div>
    );
  }

  const devices = list.data?.devices ?? [];
  const sessions = list.data?.sessions ?? [];
  const pending = devices.filter(device => device.state === 'pending').length;

  return (
    <div className="m-page m-pair m-indexed">
      <Link className="m-jump-back" to="/settings"><Icon name="back" size={15} />{t(settingsMessages, 'batchBack')}</Link>
      <header className="m-page-head">
        <h1>{t(pairingMessages, 'title')}</h1>
        <p className="m-pair__intro">
          {env.data ? t(pairingMessages, 'intro', { name: env.data.name }) : ''}
        </p>
      </header>
      <SectionNav loading={env.loading || list.loading} items={[
        ['pairing', t(pairingMessages, 'pairTitle')],
        ['devices', t(pairingMessages, 'devicesTitle'), pending],
        ['sessions', t(pairingMessages, 'sessionsTitle')],
        ['guests', t(pairingMessages, 'guestsTitle')],
      ]}>
      {(!online || list.error || env.error) && <ConnectionHelp reason={list.error?.code ?? env.error?.code} />}

      {list.error ? (
        <div className="m-error" role="alert">
          <span>{t(pairingMessages, 'loadFailed')}</span>
          <p className="m-error__detail">{list.error.message}</p>
          <Button onClick={list.reload}>{t(pairingMessages, 'retry')}</Button>
        </div>
      ) : null}

      {env.data ? (
        <SectionPanel name="pairing">
        {pending > 0 && <div className="m-pair__incoming" role="status">
          <Link to="/settings/pairing?panel=devices">
            {english ? 'Review pairing requests' : '查看待确认的配对请求'} ({pending}) <Icon name="right" size={14} />
          </Link>
        </div>}
        <PairNewDevice
          networkAccess={env.data.networkAccess}
          remoteUrls={env.data.remote?.urls ?? []}
          baseUrl={baseUrl}
          onBaseUrl={changeBase}
          busy={busy}
          run={run}
        /></SectionPanel>
      ) : null}

      {list.data ? (
        <SectionPanel name="devices"><DeviceList devices={devices} now={now} busy={busy} run={run} reload={list.reload} /></SectionPanel>
      ) : null}

      {list.data ? (
        <SessionList
          sessions={sessions}
          devices={devices}
          threads={threads.data?.threads ?? []}
          baseUrl={baseUrl}
          now={now}
          busy={busy}
          run={run}
          reload={list.reload}
        />
      ) : null}
      </SectionNav>
    </div>
  );
}
