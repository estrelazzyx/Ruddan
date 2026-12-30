import { createContext } from 'react';
import type { InboxEntry, InboxResponse } from '../../../lib/transport.ts';

// 复用当前对话已经订阅的待办。侧栏不得另选连接或按第三方请求号投递。
export const PanelInbox = createContext<{
  sourceId: string;
  environmentId: string;
  items: readonly InboxEntry[];
  stale: boolean;
  busy: string | null;
  respond: (item: InboxEntry, response: InboxResponse) => Promise<void>;
} | null>(null);
