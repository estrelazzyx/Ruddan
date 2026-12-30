/**
 * 活动区：把事件流渲染成用户消息、智能体的文字、工具调用、审批与提问、提示行。
 * 新内容到达时贴着底部滚动；人往上翻了就不打扰，只留一个“回到最新”。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Badge, Button, EmptyState, Spinner, cx } from '@marina/ui';
import { displayApprovalCommand } from '@marina/review-core/command-display';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { InboxEntry, InboxResolution, InboxResponse } from '../../../lib/transport.ts';
import { useMessageFind } from '../find/Entry.tsx';
import { RequestCard } from '../shared/components.tsx';
import { formatCompact, formatRelativeTime } from '../shared/format.ts';
import type { ThreadFeed } from '../shared/hooks.ts';
import { useNow } from '../shared/hooks.ts';
import { ChevronIcon } from '../shared/icons.tsx';
import { sharedMessages } from '../shared/messages.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import { states as childStates } from '../delegation/states.ts';
import { modelName, effortName } from '../models/choice.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { MessageBody, MessageTime } from './MessageBody.tsx';
import { buildBlocks, groupTools, requestOutcome, type Block } from './blocks.ts';
import type { TaskTarget } from '../delegation/tasks.ts';
import { detailMessages } from './messages.ts';

export interface TranscriptProps {
  feed: ThreadFeed;
  openTask?: (target: TaskTarget) => void;
  /** 仅聚焦当前父对话的输入框。原生子智能体没有独立写入口。 */
  replyInParent?: () => void;
  pending: readonly InboxEntry[];
  /** 这个线程里已经处理过的请求：请求 ID → 处理结果。 */
  resolved: ReadonlyMap<string, InboxResolution>;
  busyItemId: string | null;
  onResolve: (item: InboxEntry, response: InboxResponse) => void;
}

/** 离底部不到这个距离就算“贴着底部”。 */
const STICK_DISTANCE = 48;

export function Transcript(props: TranscriptProps): JSX.Element {
  const t = useT();
  const en = useLocale() === 'en';
  const { sync, resync } = props.feed;
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [newBelow, setNewBelow] = useState(false);
  const { chatTimes, groupTools: grouped } = useDeviceSettings();
  const blocks = useMemo(() => {
    const rows = buildBlocks(props.feed.events);
    return grouped ? groupTools(rows) : rows;
  }, [props.feed.events, grouped]);
  const count = props.feed.events.length;
  const first = props.feed.events[0]?.seq;
  const previous = useRef<{ first: number; height: number; top: number } | null>(null);

  const earlier = () => {
    const el = scroller.current;
    if (el && first) previous.current = { first, height: el.scrollHeight, top: el.scrollTop };
    props.feed.loadOlder();
  };
  const finder = useMessageFind(scroller, props.feed, earlier);

  const jumpToLatest = (): void => {
    const el = scroller.current;
    if (!el) return;
    stuck.current = true;
    el.scrollTop = el.scrollHeight;
    setNewBelow(false);
  };

  const handleScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_DISTANCE;
    stuck.current = atBottom;
    if (atBottom) setNewBelow(false);
  };

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (el.hasAttribute('data-find-hit')) { previous.current = null; return; }
    if (previous.current && first !== undefined && first < previous.current.first) {
      el.scrollTop = previous.current.top + el.scrollHeight - previous.current.height;
      previous.current = null;
    } else if (stuck.current) el.scrollTop = el.scrollHeight;
    else if (count > 0) setNewBelow(true);
  }, [count, first]);

  // 初次载入历史记录后直接落在底部。
  useEffect(jumpToLatest, []);

  if (props.feed.error && props.feed.events.length === 0) {
    return (
      <div className="m-error" role="alert">
        <span>{t(detailMessages, 'feedFailed')}</span>
        <p className="m-error__detail">{props.feed.error.message}</p>
      </div>
    );
  }

  return (
    <div className="m-transcript__wrap" data-sync={sync}>
      {sync !== 'live' && <div role="status" className="m-transcript__sync">
        {sync === 'offline' ? (en ? 'Offline · Showing previously loaded messages' : '连接已断开，显示上次加载的消息')
          : sync === 'syncing' ? (en ? 'Catching up on messages…' : '正在补齐消息…')
          : (en ? 'Some messages may be missing' : '部分消息尚未同步')}
        {sync === 'failed' && <Button size="sm" onClick={resync}>{en ? 'Retry sync' : '重新同步'}</Button>}
      </div>}
      {finder}
      <div className="m-transcript" ref={scroller} tabIndex={-1} onScroll={handleScroll} role="log" aria-live="polite" aria-relevant="additions text">
        <div className="m-transcript__inner">
          {props.feed.error && <p className="m-form__hint" role="status">
            {en ? 'Earlier messages could not be loaded.' : '暂时无法加载更早的消息。'}
          </p>}
          {props.feed.hasMore || props.feed.error ? (
            <button type="button" className="m-chip m-transcript__older" onClick={earlier} disabled={props.feed.loadingOlder}>
              {t(detailMessages, 'loadOlder')}
            </button>
          ) : null}

          {!props.feed.loading && blocks.length === 0 ? (
            <EmptyState compact title={t(detailMessages, 'emptyTitle')} description={t(detailMessages, 'emptyBody')} />
          ) : null}

          {props.feed.loading ? (
            <div className="m-skeleton" aria-hidden>
              <div className="m-skeleton__row" />
              <div className="m-skeleton__row" />
            </div>
          ) : null}

          {blocks.map((block) => {
            switch (block.kind) {
              case 'user':
                return block.entry === 'steer' ? (
                  <div key={block.seq} className="m-msg m-msg--steer">
                    <Badge tone="accent">{t(sharedMessages, 'entrySteer')}</Badge>
                    <UserMessage block={block} />
                    {chatTimes && <MessageTime at={block.at} />}
                  </div>
                ) : (
                  <div key={block.seq} className="m-msg m-msg--user">
                    <span className="m-msg__who" data-entry={block.entry} data-work={block.approvedPlan ? 'approved' : block.workMode !== 'chat' ? block.workMode : undefined}>
                      {t(sharedMessages, 'youLabel')}
                      {block.workMode === 'goal' && <Badge tone="accent">{en ? 'Goal' : '目标'}</Badge>}
                      {block.workMode === 'plan' && <Badge tone="accent">{en ? 'Plan' : '计划'}</Badge>}
                      {block.approvedPlan && <Badge tone="accent">{en ? 'Plan approved' : '已确认执行'}</Badge>}
                      {block.entry === 'queue' ? ` · ${t(sharedMessages, 'entryQueue')}` : ''}
                    </span>
                    <UserMessage block={block} />
                    {chatTimes && <MessageTime at={block.at} />}
                  </div>
                );
              case 'assistant':
                return <MessageBody key={block.seq} text={block.text} at={chatTimes ? block.at : undefined} />;
              case 'tools':
                return <details className="m-tool-group" key={block.seq}>
                  <summary>{en ? `Completed ${block.calls.length} actions` : `完成了 ${block.calls.length} 项操作`}
                    <Icon name="right" size={13} />
                  </summary>
                  <div className="m-tool-group__body">
                    {block.calls.map(call => <ToolBlock key={call.seq} block={call} />)}
                  </div>
                </details>;
              case 'tool':
                return <ToolBlock key={block.seq} block={block} />;
              case 'background': {
                const label = ({
                  running: 'toolRunning', ended: 'taskEnded', failed: 'toolFailed',
                  interrupted: 'taskStopped', unconfirmed: 'toolUnknown',
                } as const)[block.outcome];
                if (block.nativeAgent) {
                  const title = en ? 'Subagent' : '子智能体';
                  const name = block.name && block.name !== '子智能体' ? ' · ' + block.name : '';
                  const time = (at: number) => new Date(at).toLocaleString(en ? 'en' : 'zh-CN');
                  return <details key={block.seq} className="m-native-task" data-native-agent="">
                    <summary className="m-task-status" data-background={block.outcome}>
                      <Icon name="down" size={14} />
                      <span dir="auto">{title}{name}</span><span>{t(sharedMessages, label)}</span>
                    </summary>
                    <div>
                      <p>{en ? 'Read only. The provider manages this subagent. Messages go to the parent chat.'
                        : '只读。这个子智能体由服务商管理，消息发给当前父对话。'}</p>
                      <p>{en ? 'Started ' : '开始 '}{time(block.at)}
                        {block.endedAt !== undefined && <><br />{en ? 'Ended ' : '结束 '}{time(block.endedAt)}</>}</p>
                      {props.replyInParent && <Button type="button" variant="secondary" size="sm"
                        data-reply-in-parent="" onClick={props.replyInParent}>
                        {en ? 'Write in parent chat' : '回到父对话输入'}
                      </Button>}
                    </div>
                  </details>;
                }
                const target = block.delegation;
                const open = props.openTask;
                // 完成后只保留通知中的结果入口。运行中的后台占位也可能在等审批或等待核实。
                const progress = target && block.outcome !== 'ended';
                const state = block.progress && block.outcome !== 'unconfirmed'
                  ? block.progress.waitingForCheckpoint ? (en ? 'Save pending' : '待补存')
                    : block.progress.waitingForInstall ? (en ? 'Setup pending' : '待启动')
                    : childStates[block.progress.state]?.[en ? 1 : 0] : undefined;
                return <div className="m-task-status" data-background={block.outcome} key={block.seq}>
                  {target ? <span className="m-child-progress" data-child-progress="">
                    <Icon name="subtask" size={16} />
                    <span>{en ? 'Child chat' : '子对话'}{block.progress?.taskNumber && ' #' + block.progress.taskNumber} · <bdi>{block.name}</bdi>
                      <small>{state ?? t(sharedMessages, label)}
                        {block.progress && (en ? ' · Attempt ' + block.progress.attempt : ' · 第 ' + block.progress.attempt + ' 次')}
                      </small>
                    </span>
                  </span> : <span>{t(sharedMessages, 'backgroundTask')}{block.name ? ' · ' + block.name : ''}</span>}
                  {progress && open ? <Button type="button" variant="secondary" size="sm" data-task-progress=""
                    style={{ flexShrink: 0 }} aria-haspopup="dialog" onClick={() => open(target)}>
                    {block.outcome === 'running' ? (en ? 'View progress' : '查看进度') :
                      block.outcome === 'failed' ? (en ? 'View failure' : '查看失败') : (en ? 'View attempt' : '查看记录')}
                  </Button> : !target && <span>{t(sharedMessages, label)}</span>}
                </div>;
              }
              case 'permission':
              case 'question':
                return (
                  <RequestBlock
                    key={block.seq}
                    block={block}
                    pending={props.pending}
                    resolved={props.resolved}
                    busyItemId={props.busyItemId}
                    onResolve={props.onResolve}
                  />
                );
              case 'notice':
                return <Notice key={block.seq} block={block} openTask={props.openTask} />;
              default:
                return null;
            }
          })}
        </div>
      </div>
      {newBelow ? (
        <Button size="sm" className="m-transcript__jump" onClick={jumpToLatest}>
          {t(detailMessages, 'jumpToLatest')}
        </Button>
      ) : null}
    </div>
  );
}

function UserMessage({ block }: { block: Extract<Block, { kind: 'user' }> }): JSX.Element {
  const en = useLocale() === 'en';
  const details = block.model || block.effort || block.attachments?.length || block.mentions?.length;
  return <>
    {block.text && <p>{block.text}</p>}
    {!!details && <div className="m-msg__context">
      {(block.model || block.effort) && <span title={block.model}>
        {[block.model && modelName(block.model), block.effort && effortName(block.effort, en)].filter(Boolean).join(' · ')}
      </span>}
      {block.attachments?.map((file, i) => <span key={i}><Icon name="clip" size={13} />
        {file.name}{file.truncated && (en ? ' (truncated)' : '（已截断）')}</span>)}
      {block.mentions?.map((item, i) => <span key={i}>@{item.title}</span>)}
    </div>}
    <DeliveryStatus block={block} />
  </>;
}

function DeliveryStatus({ block }: { block: Extract<Block, { kind: 'user' }> }): JSX.Element | null {
  const en = useLocale() === 'en';
  const status = block.delivery;
  if (!status || status.state === 'sent') return null;
  const label = status.state === 'failed' ? (en ? 'Not sent' : '未送出') : (en ? 'Delivery unconfirmed' : '送达未确认');
  return <small role="status">{label}{status.detail && ' · ' + status.detail}</small>;
}

function RequestBlock(props: {
  block: Extract<Block, { kind: 'permission' | 'question' }>;
  pending: readonly InboxEntry[];
  resolved: ReadonlyMap<string, InboxResolution>;
  busyItemId: string | null;
  onResolve: (item: InboxEntry, response: InboxResponse) => void;
}): JSX.Element {
  const { block } = props;
  const isPermission = block.kind === 'permission';
  const payload = isPermission ? block.request : block.question;
  const kind = isPermission ? 'approval' : 'question';
  const active = props.pending.find((item) => item.kind === kind && item.requestId === payload.requestId);
  const resolution = props.resolved.get(payload.requestId);
  const outcome = resolution ? { state: requestOutcome(kind, payload.options, resolution), resolution } : null;

  return (
    <RequestCard
      item={active}
      kind={kind}
      summary={payload.summary}
      options={payload.options}
      command={isPermission ? displayApprovalCommand(block.request.command) : null}
      files={isPermission ? block.request.paths : null}
      sourceName={payload.sourceName}
      busy={!active || props.busyItemId === active.id}
      outcome={outcome}
      onPick={(optionId) => {
        if (active) props.onResolve(active, { optionId });
      }}
      onText={(text) => {
        if (active) props.onResolve(active, { text });
      }}
    />
  );
}

function ToolBlock(props: { block: Extract<Block, { kind: 'tool' }> }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { block } = props;
  const state = block.unconfirmed ? 'unknown' : block.result ? (block.result.ok ? 'done' : 'failed') : 'running';
  const stateLabel = t(sharedMessages, ({
    running: 'toolRunning', done: 'toolDone', failed: 'toolFailed', unknown: 'toolUnknown',
  } as const)[state]);

  return (
    <div className={cx('m-tool', `m-tool--${state}`)}>
      <button type="button" className="m-tool__head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="m-tool__state">
          {state === 'running' ? <Spinner /> : <span className="m-tool__mark" aria-hidden />}
        </span>
        <span className="m-tool__name">{block.name}</span>
        <span className="m-tool__summary">{block.summary}</span>
        <span className="m-tool__label">{stateLabel}</span>
        {block.result?.durationMs != null && block.result.durationMs > 0 ? (
          <span className="m-tool__time">{formatDuration(block.result.durationMs)}</span>
        ) : null}
        <ChevronIcon className={cx('m-tool__chevron', open && 'is-open')} />
      </button>
      {open ? (
        <div className="m-tool__body">
          {block.input ? (
            <div>
              <div className="m-request__label">{t(sharedMessages, 'toolInput')}</div>
              <pre className="m-tool__pre">{block.input}</pre>
            </div>
          ) : null}
          {block.result?.outputPreview ? (
            <div>
              <div className="m-request__label">{t(sharedMessages, 'toolOutput')}</div>
              <pre className="m-tool__pre">{block.result.outputPreview}</pre>
            </div>
          ) : null}
          {state === 'running' ? <p className="m-composer__hint">{t(sharedMessages, 'toolRunning')}…</p> : null}
          {state === 'unknown' && <p className="m-composer__hint">{t(sharedMessages, 'toolUnknownDetail')}</p>}
        </div>
      ) : null}
    </div>
  );
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function Notice(props: { block: Extract<Block, { kind: 'notice' }>; openTask?: (target: TaskTarget) => void }): JSX.Element | null {
  const t = useT();
  const locale = useLocale();
  const now = useNow();
  const { block } = props;

  let text: string | null = null;
  let failed = false;
  switch (block.notice) {
    case 'checkpoint':
      text = t(sharedMessages, 'noticeCheckpoint');
      break;
    case 'provider': {
      if (!block.change) break;
      const { from, to, model, contextChars, history } = block.change;
      const how = history === 'transfer' ? t(sharedMessages, 'switchedText', { count: contextChars })
        : t(sharedMessages, history === 'native' ? 'switchedNative' : 'switchedFresh');
      text = t(sharedMessages, 'changedTo', { from, to: model ? to + ' · ' + model : to, how });
      break;
    }
    case 'restored':
      text = block.restored ? t(sharedMessages, 'noticeRestored', block.restored) : t(sharedMessages, 'noticeReverted');
      break;
    case 'info':
      text = block.message ?? '';
      break;
    case 'turn-end':
      if (block.reason === 'completed') {
        if (!block.usage) return <span className="m-sr">{t(sharedMessages, 'noticeCompleted')}</span>;
        text = t(sharedMessages, 'noticeCompleted');
      }
      else if (block.reason === 'stopped') text = t(sharedMessages, 'noticeStopped');
      else if (block.reason === 'denied') text = t(sharedMessages, 'noticeDenied');
      else {
        text = t(sharedMessages, 'noticeTurnError');
        failed = true;
      }
      if (block.usage) {
        text += ` · ${t(sharedMessages, 'usageLine', {
          input: formatCompact(block.usage.inputTokens, locale),
          output: formatCompact(block.usage.outputTokens, locale),
        })}`;
      }
      break;
    case 'error':
      text = t(sharedMessages, 'noticeError', { message: block.message ?? '' });
      failed = true;
      break;
    case 'rate-limited':
      text = t(sharedMessages, 'noticeRateLimited', {
        time: block.resetAt ? formatRelativeTime(block.resetAt, now, locale) : '—',
      });
      break;
    default:
      text = null;
  }

  if (!text) return null;
  const ref = block.completedTask;
  if (ref && props.openTask) return <p className="m-notice">
    {text}{' '}
    <Button type="button" size="sm" variant="secondary" data-task-receipt="" aria-haspopup="dialog"
      onClick={() => props.openTask?.(ref)}>{locale === 'en' ? 'View result' : '查看结果'}</Button>
  </p>;
  return <p className={cx('m-notice', failed && 'm-notice--failed')} data-provider-change={block.change?.history}>{text}</p>;
}
