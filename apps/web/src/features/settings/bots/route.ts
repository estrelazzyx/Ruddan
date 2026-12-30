import type { ImBinding, ImListing, ImMethods, ImPlatform } from '../../../lib/transport.ts';

export type OfflineItem = NonNullable<ImListing['offline']>[number];
export type RelayDraft = { mode: 'direct' | 'keep' | 'setup'; url: string; token: string };

export function newRoute(saved?: ImBinding['relay']): RelayDraft {
  return { mode: saved ? 'keep' : 'direct', url: saved?.url ?? '', token: '' };
}

export function relayOrigin(text: string): string | undefined {
  // 配置只接收源地址。不要把带令牌的回调路径、查询串或用户信息拼进设置页的复制按钮。
  if (text.length > 1024 || !/^https?:\/\/[^/?#\\\s@]+\/?$/u.test(text)) return;
  try {
    const dest = new URL(text);
    if (dest.protocol === 'https:' || dest.hostname === '127.0.0.1') return dest.origin;
  } catch { /* editing */ }
}

export const validReceiverToken = (token: string) => /^[A-Za-z0-9_-]{32,128}$/.test(token);

export function pendingRoute(value: RelayDraft) {
  return value.mode === 'setup' && (!relayOrigin(value.url) || !validReceiverToken(value.token));
}

export function relayChange(value: RelayDraft, saved?: ImBinding['relay']): ImMethods['im.save']['params']['relay'] {
  if (value.mode === 'keep') return;
  if (value.mode === 'direct') return saved ? null : undefined;
  if (pendingRoute(value)) throw new Error('Incomplete receiver settings');
  return { url: relayOrigin(value.url)!, token: value.token };
}

export const hasCardSetting = (platform: ImPlatform) => platform === 'dingtalk' || platform === 'wecom';
export const hasCardSchema = (info: ImListing) =>
  info.platforms.some(p => p.id === 'dingtalk' && p.optional.includes('cardTemplateId'));

export function cardFields(keys: string[], credentials: Record<string, string>) {
  const missing = keys.filter(key => !credentials[key]?.trim());
  return { ready: keys.length > 0 && !missing.length, missing: missing.length === keys.length ? [] : missing };
}

export function approvalRoute(b: ImBinding, info: Pick<ImListing, 'notificationPolicy'>) {
  if (b.privacy || !b.approverIds.length || (info.notificationPolicy && info.notificationPolicy !== 'available')) return 'local';
  if (!hasCardSetting(b.platform)) return 'native';
  return b.approvalCards !== false && b.cardReady ? 'card' : 'text';
}

export const callback = (b: ImBinding, host: string) => (b.relay?.url ?? host).replace(/\/$/, '') + b.callbackPath;
