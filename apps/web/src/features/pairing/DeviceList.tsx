/**
 * 「已配对的设备」：等待批准的、正在用的、已经取消配对的；调整权限与取消配对（FR-RMT-05、09、12、19）。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, useState, type JSX } from 'react';
import { Badge, Button, Dialog, EmptyState } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { DeviceInfo, DeviceRole, Scope } from '../../lib/transport.ts';
import { pairingMessages } from './messages.ts';
import { ROLE_PRESETS, roleOfScopes } from './scopes.ts';
import { ROLES, ROLE_LABEL_KEY, SCOPE_HINT_KEY, SCOPE_LABEL_KEY, ScopeChips, relativeLabel, sortScopes, type Run } from './shared.tsx';

const sameSet = (a: readonly Scope[], b: readonly Scope[]): boolean => a.length === b.length && a.every((scope) => b.includes(scope));

export function DeviceList(props: { devices: readonly DeviceInfo[]; now: number; busy: boolean; run: Run; reload: () => void }): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const transport = useTransport();
  const prefix = useId();
  const [unpairing, setUnpairing] = useState<DeviceInfo | null>(null);

  const pending = props.devices.filter((device) => device.state === 'pending');
  const active = props.devices.filter((device) => device.state === 'active');
  const revoked = props.devices.filter((device) => device.state === 'revoked');

  const unpair = async (): Promise<void> => {
    const target = unpairing;
    setUnpairing(null);
    if (!target) return;
    if (await props.run(() => transport.call('session.revokeDevice', { deviceId: target.id }))) props.reload();
  };

  return (
    <>
      {pending.length > 0 ? (
        <section className="m-pair__group" aria-labelledby={`${prefix}-pending`}>
          <h2 data-section="pending" id={`${prefix}-pending`}>{t(pairingMessages, 'pendingTitle')}</h2>
          <p className="m-form__hint">{t(pairingMessages, 'pendingHint')}</p>
          {pending.map((device) => (
            <article key={device.id} className="m-pair__row m-pair__row--pending">
              <div className="m-pair__row-main">
                <div className="m-pair__row-title">
                  <strong>{device.name}</strong>
                  <Badge tone="warning">{t(pairingMessages, 'statePending')}</Badge>
                </div>
                <div className="m-pair__row-meta">
                  {t(pairingMessages, 'requestedAt', { time: relativeLabel(device.createdAt, props.now, locale, '') })}
                </div>
                <ScopeChips scopes={device.scopes} />
              </div>
              <div className="m-pair__row-actions">
                <Button size="sm" variant="primary" disabled={props.busy} onClick={() => void decide('session.approveDevice', device.id)}>
                  {t(pairingMessages, 'approve')}
                </Button>
                <Button size="sm" variant="danger" disabled={props.busy} onClick={() => void decide('session.rejectDevice', device.id)}>
                  {t(pairingMessages, 'reject')}
                </Button>
              </div>
            </article>
          ))}
        </section>
      ) : null}

      <section className="m-pair__group" aria-labelledby={`${prefix}-devices`}>
        <div className="m-pair__group-head">
          <h2 data-section="devices" id={`${prefix}-devices`}>{t(pairingMessages, 'devicesTitle')}</h2>
        </div>
        {props.devices.length === 0 ? <EmptyState compact title={t(pairingMessages, 'devicesEmpty')} /> : null}
        {active.map((device) => (
          <DeviceRow key={device.id} device={device} now={props.now} busy={props.busy} run={props.run} reload={props.reload} onUnpair={setUnpairing} />
        ))}
        {revoked.length > 0 ? (
          <details className="m-pair__revoked">
            <summary>{t(pairingMessages, 'revokedTitle', { count: revoked.length })}</summary>
            <ul className="m-pair__revoked-list">
              {revoked.map((device) => (
                <li key={device.id}>
                  <span>{device.name}</span>
                  <small>{t(pairingMessages, 'revokedAt', { time: relativeLabel(device.revokedAt, props.now, locale, '') })}</small>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      <Dialog
        open={unpairing !== null}
        onClose={() => setUnpairing(null)}
        title={t(pairingMessages, 'unpairConfirmTitle')}
        footer={
          <>
            <Button onClick={() => setUnpairing(null)}>{t(pairingMessages, 'cancel')}</Button>
            <Button variant="danger" loading={props.busy} onClick={() => void unpair()}>
              {t(pairingMessages, 'unpair')}
            </Button>
          </>
        }
      >
        <p>{t(pairingMessages, 'unpairConfirmBody', { name: unpairing?.name ?? '' })}</p>
      </Dialog>
    </>
  );

  async function decide(method: 'session.approveDevice' | 'session.rejectDevice', deviceId: string): Promise<void> {
    if (await props.run(() => transport.call(method, { deviceId }))) props.reload();
  }
}

function DeviceRow(props: { device: DeviceInfo; now: number; busy: boolean; run: Run; reload: () => void; onUnpair: (device: DeviceInfo) => void }): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const transport = useTransport();
  const { device } = props;
  // 显示的是实际生效的权限对应的角色；和哪个角色预设都对不上时如实写“自定义”。
  const effective = roleOfScopes(device.scopes);
  const [editing, setEditing] = useState(false);
  const [role, setRole] = useState<DeviceRole>(device.role);
  const [scopes, setScopes] = useState<Scope[]>([...device.scopes]);

  const start = (): void => {
    setRole(device.role);
    setScopes([...device.scopes]);
    setEditing(true);
  };
  const pickRole = (next: DeviceRole): void => {
    setRole(next);
    // 角色的预设里超出配对时授予范围的那几项给不了，只勾上给得了的。
    setScopes(ROLE_PRESETS[next].filter((scope) => device.grantedScopes.includes(scope)));
  };
  const toggle = (scope: Scope, on: boolean): void => {
    setScopes((current) => (on ? sortScopes([...current, scope]) : current.filter((item) => item !== scope)));
  };
  const dirty = !sameSet(scopes, device.scopes) || role !== device.role;
  const save = async (): Promise<void> => {
    if (await props.run(() => transport.call('session.updateDevice', { deviceId: device.id, role, scopes }))) {
      setEditing(false);
      props.reload();
    }
  };
  // 角色的预设没有超出配对时授予的范围，才允许选它；设备现在的角色始终在列表里。
  const eligible = ROLES.filter((candidate) => ROLE_PRESETS[candidate].every((scope) => device.grantedScopes.includes(scope)));
  const options = eligible.includes(device.role) ? eligible : [device.role, ...eligible];

  return (
    <article className="m-pair__row">
      <div className="m-pair__row-main">
        <div className="m-pair__row-title">
          <strong>{device.name}</strong>
          <Badge tone="neutral">{effective ? t(pairingMessages, ROLE_LABEL_KEY[effective]) : t(pairingMessages, 'customRole')}</Badge>
        </div>
        <div className="m-pair__row-meta">
          {t(pairingMessages, 'pairedAt', { time: relativeLabel(device.createdAt, props.now, locale, '') })}
          {' · '}
          {device.lastSeenAt !== null
            ? t(pairingMessages, 'lastSeen', { time: relativeLabel(device.lastSeenAt, props.now, locale, '') })
            : t(pairingMessages, 'neverSeen')}
        </div>
        <ScopeChips scopes={device.scopes} />
      </div>

      {editing ? (
        <div className="m-pair__adjust" role="group" aria-label={t(pairingMessages, 'adjust')}>
          <label className="m-form__field">
            <span className="m-form__label">{t(pairingMessages, 'roleLabel')}</span>
            <select className="m-select" value={role} disabled={props.busy} onChange={(event) => pickRole(event.target.value as DeviceRole)}>
              {options.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {t(pairingMessages, ROLE_LABEL_KEY[candidate])}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="m-pair__granted" disabled={props.busy}>
            <legend className="m-form__label">{t(pairingMessages, 'scopesLabel')}</legend>
            {sortScopes(device.grantedScopes).map((scope) => (
              <label key={scope} className="m-pair__check">
                <input type="checkbox" checked={scopes.includes(scope)} onChange={(event) => toggle(scope, event.target.checked)} />
                <span>
                  <strong>{t(pairingMessages, SCOPE_LABEL_KEY[scope])}</strong>
                  <small>{t(pairingMessages, SCOPE_HINT_KEY[scope])}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <p className="m-form__hint">{t(pairingMessages, 'cannotWiden')}</p>
          <div className="m-pair__row-actions">
            <Button size="sm" disabled={props.busy} onClick={() => setEditing(false)}>
              {t(pairingMessages, 'cancel')}
            </Button>
            <Button size="sm" variant="primary" loading={props.busy} disabled={!dirty} onClick={() => void save()}>
              {t(pairingMessages, 'save')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="m-pair__row-actions">
          <Button size="sm" disabled={props.busy} onClick={start}>
            {t(pairingMessages, 'adjust')}
          </Button>
          <Button size="sm" variant="danger" disabled={props.busy} onClick={() => props.onUnpair(device)}>
            {t(pairingMessages, 'unpair')}
          </Button>
        </div>
      )}
    </article>
  );
}
