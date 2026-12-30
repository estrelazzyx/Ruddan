/**
 * 「共享与访问」页里几个部分共用的小件：作用域与角色的名字、作用域标签、统一报错的动作、时间的写法。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useCallback, useState, type JSX } from 'react';
import { useToast } from '@marina/ui';
import { useT, type Locale } from '../../lib/i18n/index.ts';
import type { DeviceRole, Scope } from '../../lib/transport.ts';
import { toTransportError } from '../threads/shared/hooks.ts';
import { formatRelativeTime } from '../threads/shared/format.ts';
import { pairingMessages, type PairingMessageKey } from './messages.ts';

export const ROLE_LABEL_KEY: Record<DeviceRole, PairingMessageKey> = {
  viewer: 'roleViewer',
  responder: 'roleResponder',
  controller: 'roleController',
};

export const ROLE_HINT_KEY: Record<DeviceRole, PairingMessageKey> = {
  viewer: 'roleHintViewer',
  responder: 'roleHintResponder',
  controller: 'roleHintController',
};

export const SCOPE_LABEL_KEY: Record<Scope, PairingMessageKey> = {
  'env:read': 'scopeEnvRead',
  'provider:read': 'scopeProviderRead',
  'thread:read': 'scopeThreadRead',
  'thread:write': 'scopeThreadWrite',
  'terminal:operate': 'scopeTerminalOperate',
  'settings:write': 'scopeSettingsWrite',
  'session:manage': 'scopeSessionManage',
  'guest:create': 'scopeGuestCreate',
  'relay:configure': 'scopeRelayConfigure',
};

export const SCOPE_HINT_KEY: Record<Scope, PairingMessageKey> = {
  'env:read': 'scopeEnvReadHint',
  'provider:read': 'scopeProviderReadHint',
  'thread:read': 'scopeThreadReadHint',
  'thread:write': 'scopeThreadWriteHint',
  'terminal:operate': 'scopeTerminalOperateHint',
  'settings:write': 'scopeSettingsWriteHint',
  'session:manage': 'scopeSessionManageHint',
  'guest:create': 'scopeGuestCreateHint',
  'relay:configure': 'scopeRelayConfigureHint',
};

/** 界面上按这个顺序列作用域：先能看的，再能做的，最后是管理类的。 */
export const SCOPE_ORDER: readonly Scope[] = [
  'env:read', 'provider:read', 'thread:read', 'thread:write', 'terminal:operate',
  'settings:write', 'session:manage', 'guest:create', 'relay:configure',
];

export const ROLES: readonly DeviceRole[] = ['viewer', 'responder', 'controller'];

export function sortScopes(scopes: readonly Scope[]): Scope[] {
  return [...scopes].sort((a, b) => SCOPE_ORDER.indexOf(a) - SCOPE_ORDER.indexOf(b));
}

/** 一组作用域，每个一枚标签；悬停或聚焦时能看到它是做什么的。 */
export function ScopeChips(props: { scopes: readonly Scope[] }): JSX.Element | null {
  const t = useT();
  const list = sortScopes(props.scopes);
  if (list.length === 0) return null;
  return (
    <ul className="m-pair__scopes" aria-label={t(pairingMessages, 'scopesLabel')}>
      {list.map((scope) => (
        <li key={scope} className="m-chip" title={t(pairingMessages, SCOPE_HINT_KEY[scope])}>
          {t(pairingMessages, SCOPE_LABEL_KEY[scope])}
        </li>
      ))}
    </ul>
  );
}

export type Run = (action: () => Promise<unknown>, done?: string | null) => Promise<boolean>;

/**
 * 页面上的写操作都从这里走：同一时间只跑一个（按钮跟着禁用，避免连点），
 * 失败统一用一条提示报出来，服务端给的原因原样显示。
 */
export function usePairingAction(): { busy: boolean; run: Run } {
  const { toast } = useToast();
  const t = useT();
  const [busy, setBusy] = useState(false);

  const run = useCallback<Run>(async (action, done) => {
    setBusy(true);
    try {
      await action();
      if (done) toast({ title: done, tone: 'success' });
      return true;
    } catch (error) {
      toast({ title: t(pairingMessages, 'failed', { message: toTransportError(error).message }), tone: 'danger', durationMs: 8000 });
      return false;
    } finally {
      setBusy(false);
    }
  }, [toast, t]);
  return { busy, run };
}

/** 倒计时写成 9:42；不到一秒写成 0:00。 */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** 过期时刻写成“12月14日 08:00”这样的本地时间。 */
export function formatExpiry(at: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(at));
}

/** “25 分钟前”；还没有过这个时间时用给定的那句话（比如“还没连过”）。 */
export function relativeLabel(at: number | null, now: number, locale: Locale, fallback: string): string {
  return at === null ? fallback : formatRelativeTime(at, now, locale);
}
