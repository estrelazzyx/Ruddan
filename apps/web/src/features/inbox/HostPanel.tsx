import { useEffect, useRef, useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../app/transportContext.ts';
import type { Transport } from '../../lib/transport.ts';
import { useLocale } from '../../lib/i18n/index.ts';
import { useSectionFocus } from '../../lib/section-focus.ts';
import { canDispatch, showDispatch } from '../dispatch/access.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { returnFromHosts, useHostsVisit } from '../../lib/tools-history.ts';
import { routeAddress } from '../../lib/browser-routes.ts';
import type { PairHost } from '../../lib/browser-pair.ts';
import { createCredentialStore, type CredentialStore } from '../../lib/device-credential.ts';
import { JoinDevice } from '../pairing/JoinDevice.tsx';
import { inspectHost, type LinkedHost } from './linked-hosts.ts';
import { useInboxEnvironments } from './InboxEnvironments.tsx';

type Target = { host: PairHost; url: string; store: CredentialStore };
const stateText = {
  connecting: ['连接中', 'Connecting'], online: ['已连接', 'Connected'], offline: ['已离线', 'Offline'],
  revoked: ['访问已撤销', 'Access revoked'], blocked: ['请检查配对', 'Check pairing'],
};

export function HostPanel({ rootName, online }: { rootName: string; online: boolean }) {
  const links = useInboxEnvironments();
  const primary = useTransport();
  const en = useLocale() === 'en';
  const panel = useRef<HTMLDetailsElement>(null);
  const [expanded, expand] = useState(false);
  const [records, found] = useState(false);
  const send = !!links && showDispatch(primary, links.hosts);
  useEffect(() => {
    let active = true;
    found(false);
    if (!send && expanded && links && canDispatch(primary)) {
      void import('../dispatch/DispatchPage.tsx').then(page => page.hasRecords(links, primary))
        .then(has => { if (active) found(has); }, () => {});
    }
    return () => { active = false; };
  }, [expanded, send, links, primary]);
  const focus = useSectionFocus<HTMLElement>('hosts');
  const open = useLocation().query.get('section') === 'hosts';
  const visiting = useHostsVisit();
  const fromTools = useRef(false);
  useEffect(() => {
    if (!panel.current) return;
    if (open || visiting) panel.current.open = true;
    else if (fromTools.current) panel.current.open = false;
    fromTools.current = visiting;
  }, [open, visiting, !!links]);
  const [address, setAddress] = useState('');
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const probe = useRef<AbortController | null>(null);
  useEffect(() => () => probe.current?.abort(), []);
  if (!links) return null;
  const { hosts, directory, storageFailed, readings } = links;
  const offlineHint = (client: Transport) => readings.has(client.session ?? client)
    ? (en ? 'Showing last known items' : '仅显示上次同步的待办')
    : (en ? 'Items will load on reconnect' : '重连后同步待办');
  const reset = () => {
    probe.current?.abort();
    setChecking(false);
    setAddress('');
    setTarget(null);
    setConfirm('');
    setError('');
  };
  async function check() {
    if (checking) return;
    const url = routeAddress(address.trim(), directory.primary);
    setError('');
    if (!url || url === directory.primary) {
      setError(en ? 'Enter another host’s HTTPS address or a loopback URL.' : '请输入另一台主机的 HTTPS 地址或回环地址。');
      return;
    }
    const controller = new AbortController();
    probe.current = controller;
    setChecking(true);
    try {
      const host = await inspectHost(url, controller.signal);
      if (controller.signal.aborted) return;
      if (host.environmentId === directory.rootId ||
          hosts.some(h => h.id === host.environmentId && h.state !== 'revoked' && h.state !== 'blocked')) {
        setError(en ? 'This environment is already in your inbox.' : '收件箱已连接这个环境。');
        return;
      }
      setTarget({ host, url, store: createCredentialStore(null) });
    } catch {
      if (!controller.signal.aborted) setError(en ? 'Could not verify the host. Check its remote address and allowed origins.' :
        '无法核对环境。请检查远程网关地址，以及目标主机是否允许当前来源。');
    } finally { if (!controller.signal.aborted) setChecking(false); }
  }
  async function paired(item: Target) {
    const credential = await item.store.load();
    if (!credential) { reset(); return; }
    try {
      await directory.add({ credential, name: item.host.name, url: item.url });
      panel.current?.removeAttribute('open');
      reset();
    } catch { setError(en ? 'Could not add this environment.' : '未能添加此环境。'); }
  }
  async function remove(id: string) {
    try { await directory.remove(id); setConfirm(''); }
    catch { setError(en ? 'Removal failed. Check browser storage.' : '未能移除，请检查浏览器存储权限。'); }
  }
  function summary(host: LinkedHost) {
    return <div className="m-host-state" key={host.id} data-state={host.state} data-environment={host.id}>
      <div><bdi>{host.name} · {new URL(host.url).host}</bdi>
        <small>{stateText[host.state][en ? 1 : 0]}
          {host.temporary && (en ? ' · This tab only' : ' · 仅本标签页')}
          {host.state === 'online' && !host.transport.supports('inbox.list') && (en ? ' · Inbox unavailable' : ' · 无法读取待办')}
        </small>
      </div>
      {host.state === 'offline' && <Button size="sm" onClick={() => host.transport.resume?.()}>{en ? 'Retry' : '重连'}</Button>}
      {confirm !== host.id ? <Button size="sm" variant="ghost" onClick={() => setConfirm(host.id)}>{en ? 'Remove' : '移除'}</Button> :
        <div className="m-host-confirm">
          <p>{en ? 'Forget this connection in this browser? To revoke the device, use Pairing & sharing on that host.' :
            '从此浏览器移除连接？如需吊销设备，请前往目标主机的「设备配对与共享」。'}</p>
          <Button size="sm" variant="danger" onClick={() => void remove(host.id)}>{en ? 'Remove connection' : '确认移除'}</Button>
          <Button size="sm" onClick={() => setConfirm('')}>{en ? 'Cancel' : '取消'}</Button>
        </div>}
    </div>;
  }
  return <>
    <details className="m-inbox-hosts" ref={panel} onToggle={event => {
      expand(event.currentTarget.open);
      if (!event.currentTarget.open) { reset(); returnFromHosts(); }
    }}>
      <summary ref={focus}>{en ? 'Environments' : '管理环境'} · {hosts.length + 1}</summary>
      <div className="m-host-state" data-state={online ? 'online' : 'offline'} data-environment={directory.rootId}>
        <div><bdi>{rootName} · {location.host}</bdi>
          <small>{en ? 'Current' : '当前环境'} · {stateText[online ? 'online' : 'offline'][en ? 1 : 0]}</small>
        </div>
      </div>
      {hosts.map(summary)}
      {(send || records) && <Link className="m-action-link m-host-dispatch" to="/dispatch">
        {send ? (en ? 'Send a task or check the queue' : '跨环境派活与排队任务')
          : (en ? 'Manage local task records' : '管理本机排队记录')}
      </Link>}
      {!target ? <form className="m-host-address" autoComplete="off" onSubmit={event => { event.preventDefault(); void check(); }}>
        <label>{en ? 'Add an environment' : '添加环境'}
          <Input type="url" required placeholder="https://ruddan.example" autoComplete="off" spellCheck={false}
            value={address} onChange={event => setAddress(event.target.value)} disabled={checking} />
        </label>
        <Button type="submit" disabled={checking || !address.trim()} loading={checking}>{en ? 'Check host' : '核对主机'}</Button>
        <p className="m-form__hint">{en ? 'Enter the remote gateway address. The host must allow this page’s origin.' :
          '填写远程网关地址，目标主机需允许当前页面来源。'} <bdi>{location.origin}</bdi></p>
      </form> : <>
        <JoinDevice embedded key={target.host.environmentId} access={{ state: 'pair', host: target.host, reason: 'unpaired' }}
          url={target.url} store={target.store} initial={null} done={() => void paired(target)} />
        <Button size="sm" variant="ghost" onClick={reset}>{en ? 'Cancel' : '取消'}</Button>
      </>}
      {error && <p className="m-form__error" role="alert">{error}</p>}
    </details>
    {storageFailed && <p role="alert" className="m-form__warning">{en ? 'Could not access saved environments.' : '无法访问已保存的环境。'}</p>}
    {!online && hosts.length > 0 && <p role="status" className="m-host-notice">
      <bdi>{rootName} · {location.host}</bdi>{' · '}{stateText.offline[en ? 1 : 0]}{' · '}{offlineHint(primary)}
    </p>}
    {hosts.filter(h => h.state !== 'online' || h.temporary || !h.transport.supports('inbox.list')).map(h =>
      <p key={h.id} role="status" className="m-host-notice"><bdi>{h.name} · {new URL(h.url).host}</bdi>
        {' · '}{h.state !== 'online' ? stateText[h.state][en ? 1 : 0] :
          !h.transport.supports('inbox.list') ? (en ? 'Inbox unavailable' : '无法读取待办') :
          (en ? 'Not saved. Pair again after reload.' : '未能保存，刷新后需重新配对。')}
        {h.state === 'offline' && ' · ' + offlineHint(h.transport)}
      </p>)}
  </>;
}
