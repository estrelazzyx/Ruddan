import { useMemo } from 'react';
import type { Locale } from '../../lib/i18n/index.ts';
import type { Transport } from '../../lib/transport.ts';
import type { ChildOpen } from '../threads/shared/family.ts';
import { useThreadDirectory } from '../threads/shared/useThreadDirectory.ts';
import { canSwitchThreads } from './destinations.ts';
import { threadChoices } from './thread-choices.ts';

/** 只在搜索面板可见且仍有权限时把对话摘要转为搜索结果。 */
export function useThreadSearch(client: Transport, locale: Locale, open: boolean, childOpen: ChildOpen) {
  const { data } = useThreadDirectory(open && canSwitchThreads(client));
  const side = open && client.supports('thread.sideChats');
  return useMemo(() => data ? threadChoices(data.threads, locale, childOpen, side) : null, [data, locale, childOpen, side]);
}
