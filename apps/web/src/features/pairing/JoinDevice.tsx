import { clearOffline, OfflineProvider, OfflineReader } from '../offline/Offline.tsx';
import { ConnectionHelp } from '../diagnostics/ConnectionHelp.tsx';
import { InboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { listenForResume } from '../../lib/browser-resume.ts';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Input } from '@marina/ui';
import { TransportProviderContext } from '../../app/transportContext.ts';
import { browserConnection, pairBrowser, type Access, type Claim } from '../../lib/browser-pair.ts';
import { browserCredentialStore, type CredentialStore } from '../../lib/device-credential.ts';
import { webCryptoSigner, type ProofSignerProblem } from '../../lib/device-key.ts';
import { navigate } from '../../lib/router.ts';
import { forgetGuestToken } from '../../lib/guest-link.ts';
import { isPairingHash, guessDeviceName, normalizePairingCode, validPairingCode } from '../../lib/pairing-link.ts';
import { TransportError } from '../../lib/transport.ts';
import type { LiveTransport } from '../../lib/live-transport.ts';
import { useDeviceSettings } from '../../lib/deviceSettings.ts';
import './pairing.css';

const reasons: Record<string, [string, string]> = {
  unauthorized: ['访问已撤销或会话已失效。请向主机申请新的配对码。', 'Access revoked or expired. Request a new code from the host.'],
  wrong_environment: ['主机标识与预期不一致，已停止本次连接。请在主机核对地址和环境标识。', 'The host identity changed. Connection stopped. Check the address and environment ID on the host.'],
  proof_rejected: ['设备凭据验证失败。请核对主机，在「设备配对与共享」生成新码后重新配对。', 'Device verification failed. Check the host and pair again with a new code from Pairing & sharing.'],
  invalid_grant: ['主机确认的设备与配对记录不一致。请在主机核对设备列表，撤销错误的记录，再用新码配对。', 'The device and session do not match. Check the host’s device list, revoke the incorrect entry and pair with a new code.'],
  protocol: ['主机和浏览器的协议不匹配。请确认主机已更新，再刷新此页。', 'The browser and host use different protocols. Update the host, then reload this page.'],
  key_unusable: ['此浏览器已无法使用原密钥，请重新配对。', 'The previous key is unavailable. Pair again.'],
  clock_skew: ['这台设备与主机的时间相差超过 5 分钟。请在两端开启自动设置日期与时间，等待同步后重新检查。', 'The clocks differ by more than 5 minutes. Enable automatic date and time on both devices, wait for them to sync and check again.'],
  insecure_context: ['请使用主机的 HTTPS 地址，或通过本机回环地址访问。', 'Use HTTPS or a loopback address.'],
  transport_downgrade: ['请改用配对时的安全连接。', 'Use the secure connection used for pairing.'],
  unsupported: ['当前浏览器不支持设备签名，请换用支持 Ed25519 的浏览器。', 'Use a browser with Ed25519 support.'],
  invalid_code: ['配对码不正确，请重新输入。', 'Check the pairing code and try again.'],
  code_expired: ['配对码已过期，请在主机上重新生成。', 'Code expired. Generate another on the host.'],
  code_used: ['配对码已使用，请在主机上重新生成。', 'Code already used. Generate another on the host.'],
  too_many_attempts: ['尝试次数过多，请稍后再试。', 'Too many attempts. Try again later.'],
  offline: ['连接中断，请检查主机地址和网络。', 'Connection lost. Check the host and network.'],
  outcome_unknown: ['兑换结果未确认，请先在主机核对设备列表。', 'Result unknown. Check the device list on the host first.'],
  failed: ['无法完成配对，请核对主机和配对码。', 'Pairing failed. Check the host and code.'],
};

type PairAccess = Extract<Access, { state: 'pair' }>;

export function JoinDevice({ access, store, url, initial, done, embedded = false }: {
  access: PairAccess; store: CredentialStore; url: string; initial: string | null; done: () => void; embedded?: boolean;
}) {
  const { locale } = useDeviceSettings();
  const en = locale === 'en';
  const [name, setName] = useState(() => guessDeviceName(navigator.userAgent, locale));
  const [linked, link] = useState(initial);
  const [code, type] = useState('');
  const [problem, setProblem] = useState<ProofSignerProblem | null>();
  const [error, fail] = useState('');
  const [pending, setPending] = useState<Claim | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmedHost, setConfirmedHost] = useState(false);
  const checking = useRef(false);
  useEffect(() => { void webCryptoSigner.available().then(setProblem); }, []);
  useEffect(() => {
    if (!pending || error) return;
    let active = true;
    const timer = setInterval(async () => {
      if (checking.current || document.hidden) return;
      checking.current = true;
      try {
        if (await pending.check() && active) done();
      } catch (e) {
        if (active) fail(e instanceof TransportError ? e.code : 'failed');
      } finally { checking.current = false; }
    }, 4000);
    return () => { active = false; clearInterval(timer); };
  }, [pending, error, done]);
  const issue = error || (confirmedHost && access.reason === 'wrong_environment' ? '' : access.reason) || '';
  const needsCheck = ['clock_skew', 'protocol', 'transport_downgrade', 'wrong_environment'].includes(issue);
  const canPair = !needsCheck && !problem && problem !== undefined && name.trim() && validPairingCode(normalizePairingCode(linked ?? code));
  const notice = needsCheck ? issue : problem || issue;
  const message = reasons[notice] ?? (error ? reasons.failed : undefined);
  const Wrapper = embedded ? 'section' : 'main';
  const Heading = embedded ? 'h2' : 'h1';
  return <Wrapper className={embedded ? 'm-host-pair' : 'm-join'}>
    <form className="m-pair__group" autoComplete="off" onSubmit={async event => {
      event.preventDefault();
      if (!canPair || busy || pending) return;
      const input = linked ?? code;
      setBusy(true); fail(''); type(''); link(null);
      try {
        const claim = await pairBrowser(url, access.host, store, input, name);
        if (claim) setPending(claim);
        else done();
      } catch (e) { fail(e instanceof TransportError ? e.code : 'failed'); }
      finally { setBusy(false); }
    }}>
      {!embedded && <strong>Ruddan</strong>}
      <Heading>{needsCheck ? (en ? 'Check connection' : '检查连接') : pending ? (en ? 'Waiting for approval' : '等待主机批准') : (en ? 'Pair this browser' : '配对此浏览器')}</Heading>
      <div className="m-join__host"><bdi>{access.host.name}</bdi><small>{new URL(url).host} · {access.host.environmentId.slice(0, 8)}</small></div>
      {message && <p role="alert" className="m-form__warning">{message[en ? 1 : 0]}</p>}
      {needsCheck && !pending ? <>
        <Button type="button" onClick={done}>{en ? 'Check again' : '重新检查'}</Button>
        {issue === 'wrong_environment' && !error &&
          <Button type="button" onClick={() => { link(null); type(''); setConfirmedHost(true); }}>
            {en ? 'I verified this host. Enter a new code' : '已核对这台主机，输入新配对码'}
          </Button>}
      </> : pending ? <>
        <p>{en ? 'Approve this device in Pairing & sharing on the host. Keep this page open.' : '请在主机的「设备配对与共享」中批准这台设备。请保持此页打开。'}</p>
        <bdi>{name} · {pending.deviceId.slice(0, 8)}</bdi>
        {error && <Button type="button" onClick={() => fail('')}>{en ? 'Check again' : '重新检查'}</Button>}
        <Button type="button" onClick={() => location.reload()}>{en ? 'Leave and start over' : '退出并重新配对'}</Button>
      </> : <>
        <label>{en ? 'Device name' : '设备名称'}
          <Input required maxLength={64} value={name} disabled={busy} onChange={e => setName(e.target.value)} />
        </label>
        {linked ? <div className="m-review__bar">
          <span>{en ? 'Code loaded from link' : '已从链接读取配对码'}</span>
          <Button size="sm" type="button" onClick={() => link(null)}>{en ? 'Enter manually' : '手动输入'}</Button>
        </div> : <label>{en ? 'One-time code' : '一次性配对码'}
          <Input type="password" maxLength={64} autoComplete="off" spellCheck={false} required value={code}
            disabled={busy} onChange={e => type(e.target.value)} />
        </label>}
        <p className="m-pair__intro">{en ? 'Get a code in Settings → Pairing & sharing on the host. It expires in 10 minutes. Only pair a trusted browser.' :
          '在主机的「设置 → 设备配对与共享」生成配对码，10 分钟内有效。请只在信任的浏览器上配对。'}</p>
        <Button type="submit" variant="primary" disabled={!canPair || busy}>{busy ? (en ? 'Connecting…' : '正在连接…') : (en ? 'Pair and connect' : '配对并连接')}</Button>
      </>}
      <ConnectionHelp reason={notice} />
    </form>
  </Wrapper>;
}

/** 只在同源正式连接上启用设备握手。未授权时不挂载工作区，不请求线程或设置。 */
export function BrowserGate({ url, initial, children }: { url: string; initial: string | null; children: ReactNode }) {
  const en = useDeviceSettings().locale === 'en';
  const [store] = useState(browserCredentialStore);
  const [round, retry] = useState(0);
  const [view, show] = useState<{ live: LiveTransport; access: Access }>();
  const [slow, delay] = useState(false);
  const firstCode = useRef(initial);
  const codeHost = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!isPairingHash(location.hash)) return;
    try { forgetGuestToken(sessionStorage); } catch { /* storage disabled */ }
    navigate('/inbox', { replace: true });
  }, []);
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => delay(true), 8500);
    const live = browserConnection(url, store, access => {
      if (!active) return;
      clearTimeout(timer);
      // 通过链接首次访问，校时后仍可使用原码，但仅限同一个主机。
      if (access.state === 'pair' && firstCode.current) {
        codeHost.current ??= access.host.environmentId;
        if (codeHost.current !== access.host.environmentId) access = { ...access, reason: 'wrong_environment' };
      }
      if (access.state === 'ready' || access.reason === 'wrong_environment') firstCode.current = null;
      if (access.state === 'pair' && access.reason !== 'clock_skew') void clearOffline().catch(() => {});
      show({ live, access });
    });
    const stop = listenForResume(() => live.resume?.());
    live.connect();
    return () => { active = false; stop(); clearTimeout(timer); live.dispose(); };
  }, [round, url, store]);
  function reconnect() {
    if (view?.access.state === 'pair' && view.access.reason !== 'clock_skew') firstCode.current = null;
    delay(false);
    show(undefined);
    retry(n => n + 1);
  }
  if (!view) {
    const fallback = <main className="m-join"><div className="m-pair__group">
      <p role="status">{slow ? (en ? 'Host unavailable. Reconnecting…' : '暂时无法连接主机，正在重试…') : (en ? 'Connecting to Ruddan…' : '正在连接 Ruddan…')}</p>
      {slow && <>
        <Button onClick={reconnect}>{en ? 'Retry now' : '立即重试'}</Button>
        <ConnectionHelp />
      </>}
    </div></main>;
    return firstCode.current ? fallback : <OfflineReader store={store} fallback={fallback} />;
  }
  if (view.access.state === 'pair') return <JoinDevice key={round} access={view.access} store={store} url={url} initial={firstCode.current} done={reconnect} />;
  return <TransportProviderContext.Provider key={JSON.stringify([view.live.environmentId, view.live.session?.id, view.live.session?.scopes])} value={view.live}>
    {view.access.remote && !store.persistent && <div role="status" className="m-form__warning">
      {en ? 'Browser storage unavailable. Refreshing will require pairing again.' : '浏览器无法保存设备凭据，刷新后需要重新配对。'}
    </div>}
    <InboxEnvironments rootId={view.live.environmentId!} rootSession={view.live.session?.id ?? null} url={url}>
      <OfflineProvider live={view.live}>{children}</OfflineProvider>
    </InboxEnvironments>
  </TransportProviderContext.Provider>;
}
