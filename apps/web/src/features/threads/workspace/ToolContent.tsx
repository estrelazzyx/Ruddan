import type { ThreadSummary } from '../../../lib/transport.ts';
import type { Tool } from './WorkspaceRail.tsx';
import { PrSidePanel } from '../../git/PrSidePanel.tsx';
import { FilesSidePanel } from '../../files/FilesSidePanel.tsx';
import { SideChat } from './SideChat.tsx';
import { DiffPane } from './DiffPane.tsx';
import { BrowserPane } from './BrowserPane.tsx';
import './tools.css';

export function ToolContent({ thread, tool, value, delegate, linkedSide, unpin }: {
  linkedSide?: string; unpin?: () => void;
  thread: ThreadSummary; tool: Tool; value?: string; close: () => void; delegate?: () => void;
}) {
  switch (tool) {
    case 'side': return <SideChat thread={thread} linkedSide={linkedSide} unpin={unpin} focus={value} delegate={delegate} />;
    case 'browser': return <BrowserPane initial={value} />;
    case 'files': return <FilesSidePanel threadId={thread.id} />;
    case 'pr': return <PrSidePanel threadId={thread.id} />;
    case 'diff': return <DiffPane threadId={thread.id} />;

  }
}
