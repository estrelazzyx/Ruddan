import { SectionPanel } from '../../app/shell/SectionNav.tsx';
/**
 * 「活跃会话」与「只读访客链接」（FR-RMT-09、10）：断开单个会话、全部断开；创建与关闭只读分享。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useId, useState, type FormEvent, type JSX } from 'react';
import { Badge, Button, Dialog, EmptyState, useToast } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { copyText } from '../../lib/clipboard.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import type { DeviceInfo, GuestGrantView, SessionInfo, ThreadSummary } from '../../lib/transport.ts';
import { PlusIcon } from '../threads/shared/icons.tsx';
import { pairingMessages } from './messages.ts';
import { guestLink } from './scopes.ts';
import { ScopeChips, formatExpiry, relativeLabel, type Run } from './shared.tsx';

/** 访客链接的有效期，供人选择。 */
const TTLS: readonly { ms: number; key: 'ttlDay' | 'ttlWeek' | 'ttlMonth' }[] = [
  { ms: 24 * 60 * 60_000, key: 'ttlDay' },
  { ms: 7 * 24 * 60 * 60_000, key: 'ttlWeek' },
  { ms: 30 * 24 * 60 * 60_000, key: 'ttlMonth' },
];

export function SessionList(props: {
  sessions: readonly SessionInfo[];
  devices: readonly DeviceInfo[];
  threads: readonly ThreadSummary[];
  baseUrl: string;
  now: number;
  busy: boolean;
  run: Run;
  reload: () => void;
}): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const transport = useTransport();
  const { toast } = useToast();
  const prefix = useId();
  const [confirmAll, setConfirmAll] = useState(false);
  const [threadId, setThreadId] = useState('');
  const [ttlMs, setTtlMs] = useState<number>(TTLS[1]?.ms ?? 0);
  // 链接只在创建时显示这一次：令牌只出现在那一次响应里，服务端不保存明文。
  const [created, setCreated] = useState<{ id: string; link: string | null; token: string; expiresAt: number; threadId: string } | null>(null);

  // 设备会话列在这里；访客链接在下面单独一段里列出与关闭，不重复。
  const live = props.sessions.filter((session) => session.revokedAt === null && session.kind === 'device');
  const guests = props.sessions.filter((session) => session.revokedAt === null && session.kind === 'guest');
  const titleOf = (id: string | null): string => props.threads.find((thread) => thread.id === id)?.title ?? '…';
  const deviceName = (id: string | null): string => props.devices.find((device) => device.id === id)?.name ?? t(pairingMessages, 'unknownDevice');

  const revokeAll = async (): Promise<void> => {
    setConfirmAll(false);
    if (await props.run(() => transport.call('session.revokeAll', {}))) props.reload();
  };

  const createGuest = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const picked = threadId || props.threads[0]?.id;
    if (!picked) return;
    await props.run(async () => {
      const grant: GuestGrantView = await transport.call('guest.create', { threadId: picked, ttlMs });
      const link = props.baseUrl.trim() === '' ? null : guestLink(props.baseUrl, grant.token);
      setCreated({ id: grant.id, link, token: grant.token, expiresAt: grant.expiresAt, threadId: grant.threadId });
    });
    props.reload();
  };

  const closeGuest = async (id: string): Promise<void> => {
    if (await props.run(() => transport.call('guest.close', { id }))) {
      setCreated((current) => (current?.id === id ? null : current));
      props.reload();
    }
  };

  const copy = async (text: string): Promise<void> => {
    const ok = await copyText(text);
    toast({ title: t(pairingMessages, ok ? 'copied' : 'copyFailed'), tone: ok ? 'success' : 'warning' });
  };

  return (
    <>
      <SectionPanel name="sessions"><section className="m-pair__group" aria-labelledby={`${prefix}-sessions`}>
        <div className="m-pair__group-head">
          <h2 data-section="sessions" id={`${prefix}-sessions`}>{t(pairingMessages, 'sessionsTitle')}</h2>
          {live.length > 0 ? (
            <Button size="sm" variant="danger" disabled={props.busy} onClick={() => setConfirmAll(true)}>
              {t(pairingMessages, 'disconnectAll')}
            </Button>
          ) : null}
        </div>
        {live.length === 0 ? <EmptyState compact title={t(pairingMessages, 'sessionsEmpty')} /> : null}
        {live.map((session) => {
          const expired = session.idleExpiresAt <= props.now;
          return (
            <article key={session.id} className="m-pair__row">
              <div className="m-pair__row-main">
                <div className="m-pair__row-title">
                  <strong>{session.kind === 'guest' ? titleOf(session.guestThreadId) : deviceName(session.deviceId)}</strong>
                  {session.kind === 'guest' ? <Badge tone="info">{t(pairingMessages, 'guestBadge')}</Badge> : null}
                  {expired ? <Badge tone="neutral">{t(pairingMessages, 'stateExpired')}</Badge> : null}
                </div>
                <div className="m-pair__row-meta">
                  {t(pairingMessages, 'lastActive', { time: relativeLabel(session.lastActiveAt, props.now, locale, '') })}
                  {' · '}
                  {t(pairingMessages, 'idleExpiry', { time: formatExpiry(session.idleExpiresAt, locale) })}
                </div>
                <ScopeChips scopes={session.scopes} />
              </div>
              <div className="m-pair__row-actions">
                {session.kind === 'guest' ? (
                  <Button size="sm" variant="danger" disabled={props.busy} onClick={() => void closeGuest(session.id)}>
                    {t(pairingMessages, 'closeShare')}
                  </Button>
                ) : (
                  <Button size="sm" disabled={props.busy} onClick={() => void disconnect(session.id)}>
                    {t(pairingMessages, 'disconnect')}
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </section></SectionPanel>

      <SectionPanel name="guests"><section className="m-pair__group" aria-labelledby={`${prefix}-guests`}>
        <h2 data-section="guests" id={`${prefix}-guests`}>{t(pairingMessages, 'guestsTitle')}</h2>
        <p className="m-form__hint">{t(pairingMessages, 'guestHint')}</p>
        {props.threads.length === 0 ? (
          <p className="m-form__hint">{t(pairingMessages, 'noThreads')}</p>
        ) : (
          <form className="m-pair__guest-form" onSubmit={(event) => void createGuest(event)}>
            <label className="m-form__field">
              <span className="m-form__label">{t(pairingMessages, 'threadLabel')}</span>
              <select className="m-select" value={threadId || props.threads[0]?.id} disabled={props.busy} onChange={(event) => setThreadId(event.target.value)}>
                {props.threads.map((thread) => (
                  <option key={thread.id} value={thread.id}>
                    {thread.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="m-form__field">
              <span className="m-form__label">{t(pairingMessages, 'guestTtlLabel')}</span>
              <select className="m-select" value={ttlMs} disabled={props.busy} onChange={(event) => setTtlMs(Number(event.target.value))}>
                {TTLS.map((option) => (
                  <option key={option.ms} value={option.ms}>
                    {t(pairingMessages, option.key)}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" variant="primary" loading={props.busy}>
              <PlusIcon />
              {t(pairingMessages, 'createGuest')}
            </Button>
          </form>
        )}

        {created ? (
          <div className="m-pair__grant" role="group" aria-label={t(pairingMessages, 'guestsTitle')}>
            <div className="m-pair__grant-head">
              <span>{titleOf(created.threadId)}</span>
              <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
                {t(pairingMessages, 'hide')}
              </Button>
            </div>
            {created.link ? (
              <code className="m-pair__link">{created.link}</code>
            ) : (
              <>
                <p className="m-form__warning">{t(pairingMessages, 'guestNoLink')}</p>
                <code className="m-pair__code m-pair__code--small">{created.token}</code>
              </>
            )}
            <div className="m-pair__grant-actions">
              <Button size="sm" onClick={() => void copy(created.link ?? created.token)}>
                {t(pairingMessages, 'copyLink')}
              </Button>
              <Button size="sm" variant="danger" disabled={props.busy} onClick={() => void closeGuest(created.id)}>
                {t(pairingMessages, 'closeShare')}
              </Button>
            </div>
            <p className="m-form__hint">
              {t(pairingMessages, 'idleExpiry', { time: formatExpiry(created.expiresAt, locale) })}。{t(pairingMessages, 'guestOnce')}
            </p>
          </div>
        ) : null}

        {guests.length > 0 ? (
          <ul className="m-pair__guests">
            {guests.map((session) => (
              <li key={session.id} className="m-pair__row">
                <div className="m-pair__row-main">
                  <div className="m-pair__row-title">
                    <strong>{titleOf(session.guestThreadId)}</strong>
                    <Badge tone="info">{t(pairingMessages, 'guestBadge')}</Badge>
                  </div>
                  <div className="m-pair__row-meta">
                    {t(pairingMessages, 'idleExpiry', { time: formatExpiry(session.idleExpiresAt, locale) })}
                  </div>
                </div>
                <Button size="sm" variant="danger" disabled={props.busy} onClick={() => void closeGuest(session.id)}>
                  {t(pairingMessages, 'closeShare')}
                </Button>
              </li>
            ))}
          </ul>
        ) : created ? null : (
          <p className="m-form__hint">{t(pairingMessages, 'guestsEmpty')}</p>
        )}
      </section></SectionPanel>

      <Dialog
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title={t(pairingMessages, 'disconnectAllTitle')}
        footer={
          <>
            <Button onClick={() => setConfirmAll(false)}>{t(pairingMessages, 'cancel')}</Button>
            <Button variant="danger" loading={props.busy} onClick={() => void revokeAll()}>
              {t(pairingMessages, 'disconnectAll')}
            </Button>
          </>
        }
      >
        <p>{t(pairingMessages, 'disconnectAllBody')}</p>
      </Dialog>
    </>
  );

  async function disconnect(sessionId: string): Promise<void> {
    if (await props.run(() => transport.call('session.revoke', { sessionId }))) props.reload();
  }
}
