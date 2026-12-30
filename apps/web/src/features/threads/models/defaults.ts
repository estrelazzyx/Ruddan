import { useMemo } from 'react';
import type { ProviderCapabilities, WorkMode } from '@marina/contracts';
import type { Transport } from '../../../lib/transport.ts';
import { allowedID, levelsFor } from './catalog.ts';
import type { ModelChoice } from './choice.ts';

export type NewChatDefaults = { choice: ModelChoice | null; mode: WorkMode };
export const emptyDefaults: NewChatDefaults = { choice: null, mode: 'chat' };
const fallback = new Map<string, NewChatDefaults>();

export function chatDefaultsKey(transport: Transport) {
  const id = 'environmentId' in transport ? transport.environmentId : null;
  if (transport.session?.kind === 'guest') return null;
  if (transport.kind !== 'live') return 'ruddan.new-chat.demo';
  return id && typeof id === 'string' ? 'ruddan.new-chat.v1.' + id : null;
}

export function decodeDefaults(value: unknown): NewChatDefaults {
  if (!value || typeof value !== 'object') return emptyDefaults;
  const { mode, choice } = value as Record<string, unknown>;
  const result: NewChatDefaults = { mode: mode === 'plan' || mode === 'goal' ? mode : 'chat', choice: null };
  if (!choice || typeof choice !== 'object') return result;
  const { driverId, instanceId, model, effort } = choice as Record<string, unknown>;
  if (typeof driverId !== 'string' || !allowedID(driverId) ||
     !(instanceId === null || typeof instanceId === 'string' && allowedID(instanceId)) ||
     !(model === null || typeof model === 'string' && allowedID(model)) ||
     !(effort === undefined || typeof effort === 'string' && levelsFor(driverId, model).includes(effort))) return result;
  result.choice = { driverId, model, instanceId, ...(effort && { effort }) };
  return result;
}

export function readChatDefaults(key: string | null) {
  if (!key) return emptyDefaults;
  if (fallback.has(key)) return fallback.get(key)!;
  try { return decodeDefaults(JSON.parse(localStorage.getItem(key) ?? 'null')); }
  catch { return emptyDefaults; }
}

/** 不保存权限、程序、启动参数、账号名称或凭据。 */
export function saveChatDefaults(key: string, next: NewChatDefaults) {
  const clean = decodeDefaults(next);
  try {
    if (!clean.choice && clean.mode === 'chat') localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(clean));
    fallback.delete(key);
    return true;
  } catch {
    fallback.set(key, clean);
    return false;
  }
}

// 已经在编辑的表单不跟随其它标签页日后对默认值的更改。
export function useInitialChatDefaults(transport: Transport) {
  const key = chatDefaultsKey(transport);
  return useMemo(() => readChatDefaults(key), [key]);
}

export function defaultDriver(adapters: readonly { id: string }[]) {
  return ['codex', 'claude', 'opencode'].find(id => adapters.some(row => row.id === id)) ?? adapters[0]?.id ?? '';
}

export function acceptsDefault(choice: ModelChoice, caps?: ProviderCapabilities) {
  return !!caps && caps.output === 'structured' && (!choice.model || caps.supportsModelSelection)
    && (!choice.effort || caps.supportsTurnEffort && levelsFor(choice.driverId, choice.model).includes(choice.effort));
}
