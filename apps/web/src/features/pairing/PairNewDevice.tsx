/**
 * 「配对新设备」：先选好要给的权限，再生成一次性配对码、链接与二维码（FR-RMT-04、12、19）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useId, useState, type JSX } from 'react';
import { Button, Input, Switch, cx, useToast } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { copyText } from '../../lib/clipboard.ts';
import { useT } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import type { DeviceRole, PairingGrantView, Scope } from '../../lib/transport.ts';
import { PlusIcon } from '../threads/shared/icons.tsx';
import { pairingMessages } from './messages.ts';
import { QrCode } from './QrCode.tsx';
import { EXTRA_SCOPES, formatCode, isLoopbackHost, parseBase, scopesFor } from './scopes.ts';
import { ROLE_HINT_KEY, ROLE_LABEL_KEY, ROLES, SCOPE_HINT_KEY, SCOPE_LABEL_KEY, ScopeChips, formatCountdown, type Run } from './shared.tsx';

export function PairNewDevice(props: {
  networkAccess: boolean;
  /** 服务端给出的、别的设备可能连得上的地址（只在开着网络访问时有值）。 */
  remoteUrls: readonly string[];
  baseUrl: string;
  onBaseUrl: (value: string) => void;
  busy: boolean;
  run: Run;
}): JSX.Element {
  const t = useT();
  const transport = useTransport();
  const { toast } = useToast();
  const prefix = useId();
  // 默认给“可回复”，并且等这台设备上的人批准：配对码可能被别人看到，批准之前对方什么也做不了。
  const [role, setRole] = useState<DeviceRole>('responder');
  const [extras, setExtras] = useState<Scope[]>([]);
  const [requireApproval, setRequireApproval] = useState(true);
  const [grant, setGrant] = useState<(PairingGrantView & { clockOffset: number }) | null>(null);
  const [, setTick] = useState(0);
  const remaining = grant ? grant.expiresAt - (Date.now() + grant.clockOffset) : 0;
  const expired = grant !== null && remaining <= 0;
  useEffect(() => {
    if (!grant || expired) return;
    const id = setInterval(() => setTick(value => value + 1), 1000);
    return () => clearInterval(id);
  }, [grant, expired]);

  const base = props.baseUrl.trim() === '' ? null : parseBase(props.baseUrl);
  const baseInvalid = props.baseUrl.trim() !== '' && base === null;
  // 只有本机能用的地址（回环地址）别的设备打不开：不算填错，但要提醒。
  const baseLoopback = base !== null && isLoopbackHost(base.hostname);
  const candidates = props.remoteUrls.filter((url) => parseBase(url) !== null);
  const baseHintKey = baseInvalid ? 'baseInvalid' : baseLoopback ? 'baseLoopback' : base ? (base.protocol === 'http:' ? 'plainHttp' : 'baseHint') : candidates.length === 0 && props.networkAccess ? 'noRemoteUrl' : 'baseHint';
  const grantUrl = expired ? null : (grant?.url ?? null);

  const create = async (): Promise<void> => {
    // 起始地址填错了就不生成：宁可不给链接，也不给一个打不开的。
    if (baseInvalid) return;
    await props.run(async () => {
      // 父页面已读取环境。只在发码时校时一次，将本次钟差随配对码一起保存。
      const before = Date.now();
      const clockOffset = await transport.call('env.status', {}).then(
        status => status.now - (before + Date.now()) / 2, () => 0,
      );
      const result = await transport.call('env.pair.create', {
        role,
        scopes: scopesFor(role, extras),
        requireApproval,
        // 起始地址没填就只要配对码，服务端不会替我们猜一个地址。
        ...(base ? { baseUrl: base.toString() } : {}),
      });
      setGrant({ ...result, clockOffset });
    });
  };

  const copy = async (text: string): Promise<void> => {
    const ok = await copyText(text);
    toast({ title: t(pairingMessages, ok ? 'copied' : 'copyFailed'), tone: ok ? 'success' : 'warning' });
  };

  const toggleExtra = (scope: (typeof EXTRA_SCOPES)[number], on: boolean): void => {
    setExtras((current) => (on ? [...new Set([...current, scope])] : current.filter((item) => item !== scope)));
  };

  return (
    <section className="m-pair__group" aria-labelledby={`${prefix}-title`}>
      <h2 data-section="pairing" id={`${prefix}-title`}>{t(pairingMessages, 'pairTitle')}</h2>

      <fieldset className="m-pair__roles" disabled={props.busy}>
        <legend>{t(pairingMessages, 'permissionLabel')}</legend>
        {ROLES.map((candidate) => (
          <label key={candidate} className="m-pair__role">
            <input type="radio" name={`${prefix}-role`} value={candidate} checked={role === candidate} onChange={() => setRole(candidate)} />
            <span className="m-pair__role-name">{t(pairingMessages, ROLE_LABEL_KEY[candidate])}</span>
            <span className="m-pair__role-hint">{t(pairingMessages, ROLE_HINT_KEY[candidate])}</span>
          </label>
        ))}
      </fieldset>

      <fieldset className="m-pair__extras" disabled={props.busy}>
        <legend>{t(pairingMessages, 'extraLabel')}</legend>
        <p className="m-form__hint">{t(pairingMessages, 'extraHint')}</p>
        {EXTRA_SCOPES.map((scope) => (
          <label key={scope} className="m-pair__check">
            <input type="checkbox" checked={extras.includes(scope)} onChange={(event) => toggleExtra(scope, event.target.checked)} />
            <span>
              <strong>{t(pairingMessages, SCOPE_LABEL_KEY[scope])}</strong>
              <small>{t(pairingMessages, SCOPE_HINT_KEY[scope])}</small>
            </span>
          </label>
        ))}
      </fieldset>

      <Switch
        checked={requireApproval}
        onChange={setRequireApproval}
        disabled={props.busy}
        label={t(pairingMessages, 'requireApproval')}
        description={t(pairingMessages, 'requireApprovalHint')}
      />

      <details className="m-pair__base" open={props.networkAccess && base === null}>
        <summary>
          {t(pairingMessages, 'baseLabel')}
          <small>{base ? base.toString() : t(pairingMessages, 'baseHint')}</small>
        </summary>
        {candidates.length > 1 ? (
          <div className="m-pair__candidates" role="group" aria-label={t(pairingMessages, 'baseCandidates')}>
            <span>{t(pairingMessages, 'baseCandidates')}</span>
            {candidates.map((url) => (
              <button
                key={url}
                type="button"
                className={cx('m-chip', base !== null && base.toString() === parseBase(url)?.toString() && 'is-active')}
                aria-pressed={base !== null && base.toString() === parseBase(url)?.toString()}
                onClick={() => props.onBaseUrl(url)}
              >
                {url}
              </button>
            ))}
          </div>
        ) : null}
        <Input
          aria-label={t(pairingMessages, 'baseLabel')}
          value={props.baseUrl}
          placeholder="http://192.168.1.5:47101"
          autoComplete="off"
          inputMode="url"
          onChange={(event) => props.onBaseUrl(event.target.value)}
        />
        <p className={baseInvalid ? 'm-form__error' : 'm-form__hint'} role={baseInvalid ? 'alert' : undefined}>
          {t(pairingMessages, baseHintKey)}
        </p>
      </details>

      {!props.networkAccess ? (
        <p className="m-form__warning">
          {t(pairingMessages, 'noNetwork')} <Link to="/settings?section=network">{t(pairingMessages, 'openSettings')}</Link>
        </p>
      ) : null}

      <div className="m-pair__generate">
        <Button variant="primary" loading={props.busy} onClick={() => void create()}>
          <PlusIcon />
          {t(pairingMessages, grant ? 'regenerate' : 'generate')}
        </Button>
      </div>

      {grant ? (
        expired ? (
          <p className="m-form__hint" role="status">
            {t(pairingMessages, 'expired')}
          </p>
        ) : (
          <div className="m-pair__grant" role="group" aria-label={t(pairingMessages, 'grantLabel')}>
            <div className="m-pair__grant-head">
              <span>
                {t(pairingMessages, 'grantLabel')} · {t(pairingMessages, 'expiresIn', { time: formatCountdown(remaining) })}
              </span>
              <Button size="sm" variant="ghost" onClick={() => setGrant(null)}>
                {t(pairingMessages, 'hide')}
              </Button>
            </div>
            {grantUrl ? <QrCode value={grantUrl} label={t(pairingMessages, 'qrLabel')} /> : <p className="m-form__warning">{t(pairingMessages, 'noLink')}</p>}
            <code className="m-pair__code">{formatCode(grant.code)}</code>
            <div className="m-pair__grant-actions">
              <Button size="sm" onClick={() => void copy(grant.code)}>
                {t(pairingMessages, 'copyCode')}
              </Button>
              {grantUrl ? (
                <Button size="sm" onClick={() => void copy(grantUrl)}>
                  {t(pairingMessages, 'copyLink')}
                </Button>
              ) : null}
            </div>
            {grantUrl ? <code className="m-pair__link">{grantUrl}</code> : null}
            <div className="m-pair__grant-scopes">
              <span>{t(pairingMessages, 'permissionLabel')}</span>
              <ScopeChips scopes={grant.scopes} />
            </div>
            <p className="m-form__hint">{t(pairingMessages, 'grantHint')}</p>
          </div>
        )
      ) : null}
    </section>
  );
}
