import { useContext, useRef, useState } from 'react';
import { displayApprovalCommand } from '@marina/review-core/command-display';
import { Icon } from '../../../app/shell/Icon.tsx';
import { useTransportStatus, useTransportSupports } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { InboxResponse, ThreadEvent } from '../../../lib/transport.ts';
import { RequestCard } from '../shared/components.tsx';
import { PanelInbox } from './PanelInbox.ts';

export type PanelRecipient = {
  kind: 'side' | 'child';
  sourceId: string;
  environmentId: string;
  taskNumber?: number;
};

// 只展示服务端确认属于当前面板的请求，换对话时重新选择，不把处理结果套用给下一张卡。
export function PanelRequests({ threadId, peer, events, live }: {
  threadId: string;
  peer: PanelRecipient;
  events: readonly ThreadEvent[];
  live: boolean;
}) {
  const scope = useContext(PanelInbox);
  const en = useLocale() === 'en';
  const online = useTransportStatus() === 'online';
  const answer = useTransportSupports('inbox.resolve');
  const [selected, show] = useState<string | null>(null);
  const region = useRef<HTMLDivElement>(null);
  if (!scope || scope.sourceId !== peer.sourceId || scope.environmentId !== peer.environmentId) return null;
  const requests = scope.items.filter(item => item.threadId === threadId && item.environmentId === peer.environmentId &&
    (item.kind === 'approval' || item.kind === 'question') &&
    !events.some(e => e.payload.type === 'inbox.resolved' && e.payload.itemId === item.id));
  if (!requests.length) return null;
  const request = requests.find(item => item.id === selected);
  const destination = peer.kind === 'child'
    ? (en ? 'Child chat' : '子对话') + (peer.taskNumber ? ' #' + peer.taskNumber : '')
    : en ? 'Side chat' : '侧边聊天';
  const disabled = !online || !live || scope.stale || !request || scope.busy === request.id;
  const respond = (response: InboxResponse) => {
    if (!request || !answer || disabled) return;
    void scope.respond(request, response);
  };
  const toggle = (id: string) => {
    show(selected === id ? null : id);
    if (region.current) region.current.scrollTop = 0;
  };
  return <section className="m-related-requests" aria-label={destination} data-reviewing={!!request}>
    {requests.filter(item => !request || item === request).map(item => {
      const label = item.kind === 'approval' ? (en ? 'Review approval' : '查看审批') : (en ? 'View question' : '查看提问');
      return <button type="button" data-related-pending={item.kind} key={item.id} aria-expanded={!!request}
        title={item.summary} onClick={() => toggle(item.id)}>
        <Icon name="inbox" size={15}/><strong>{request ? en ? 'Back to messages' : '收起待办' : label}</strong>
        <span dir="auto">{request ? <>{destination} · <bdi>{request.threadTitle}</bdi></> : item.summary}</span>
        <Icon name={request ? 'down' : 'right'} size={14}/>
      </button>;
    })}
    {request && <div key={request.id} ref={region} className="m-related-card" data-related-card={request.kind}>
      <RequestCard item={request} kind={request.kind === 'question' ? 'question' : 'approval'} plain
        summary={request.summary} options={request.options} command={displayApprovalCommand(request.command)}
        files={request.paths} sourceName={request.agentName} busy={disabled}
        onPick={optionId => respond({optionId})} onText={text => respond({text})}/>
    </div>}
  </section>;
}
