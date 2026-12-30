/**
 * 线程与收件箱共用的小组件：状态徽标、运行模式下拉、审批与提问卡。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useMemo, useSyncExternalStore, type FormEvent, type JSX } from 'react';
import { Badge, Button, Input, cx, type Tone } from '@marina/ui';
import { useTransport, useTransportStatus, useTransportSupports } from '../../../app/transport.tsx';
import { requestDraft } from '../detail/composer-drafts.ts';
import { useLocale, useT, type Translate } from '../../../lib/i18n/index.ts';
import { checkState } from './verification.ts';
import type { InboxEntry, InboxKind, InboxResolution, PermissionMode, PermissionOption, ProviderCapabilities, ThreadStatus } from '../../../lib/transport.ts';
import { sharedMessages, type SharedMessageKey } from './messages.ts';
import './shared.css';

export const STATUS_LABEL_KEY: Record<ThreadStatus, SharedMessageKey> = {
  idle: 'statusIdle',
  running: 'statusRunning',
  waiting: 'statusWaiting',
  ready: 'statusReady',
  readyUnverified: 'statusReadyUnverified',
  failed: 'statusFailed',
};

/** 等待中用提醒色，验证失败与失败用危险色，就绪用成功色。 */
export const STATUS_TONE: Record<ThreadStatus, Tone> = {
  idle: 'neutral',
  running: 'accent',
  waiting: 'warning',
  ready: 'success',
  readyUnverified: 'danger',
  failed: 'danger',
};

export const MODE_LABEL_KEY: Record<PermissionMode, SharedMessageKey> = {
  supervised: 'modeSupervised',
  autoAcceptEdits: 'modeAutoAcceptEdits',
  auto: 'modeAuto',
  fullAccess: 'modeFullAccess',
};

export const MODE_HINT_KEY: Record<PermissionMode, SharedMessageKey> = {
  supervised: 'modeHintSupervised',
  autoAcceptEdits: 'modeHintAutoAcceptEdits',
  auto: 'modeHintAuto',
  fullAccess: 'modeHintFullAccess',
};

export const KIND_LABEL_KEY: Record<InboxKind, SharedMessageKey> = {
  approval: 'kindApproval',
  question: 'kindQuestion',
  review: 'kindReview',
  waiting: 'statusWaiting',
  failed: 'kindFailure',
};

export const KIND_TONE: Record<InboxKind, Tone> = {
  approval: 'warning',
  question: 'accent',
  review: 'success',
  waiting: 'warning',
  failed: 'danger',
};

/** 选一个提供方支持的档位；它一个都不支持时才回落到监督（FR-PRM-01、06）。 */
export function pickMode(supported: readonly PermissionMode[], wanted: PermissionMode): PermissionMode | null {
  if (supported.includes(wanted)) return wanted;
  if (supported.includes('supervised')) return 'supervised';
  return supported[0] ?? null;
}

export function ThreadStatusBadge(props: { status: ThreadStatus; reason?: string | null; className?: string }): JSX.Element {
  const t = useT();
  const en = useLocale() === 'en';
  const check = props.reason === 'checkpoint-failed'
    ? { label: en ? 'Save pending' : '待补存', tone: 'warning' as const } : checkState(props.reason, en);
  const background = props.status === 'idle' && props.reason === 'background:running';
  const incomplete = props.status === 'idle' && props.reason === 'background:incomplete';
  const label = background ? 'statusBackground'
    : incomplete ? 'statusBackgroundIncomplete' : STATUS_LABEL_KEY[props.status];
  return (
    <Badge tone={check?.tone ?? (incomplete ? 'warning' : background ? 'accent' : STATUS_TONE[props.status])}
      className={cx('m-status', `m-status--${props.status}`, props.className)}>
      <span className="m-status__dot" aria-hidden />
      {check?.label ?? t(sharedMessages, label)}
    </Badge>
  );
}

export interface ModeSelectProps {
  value: PermissionMode;
  capabilities: ProviderCapabilities;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
  id?: string;
}

/** 只列出这个提供方真正支持的档位（FR-PRM-01）。 */
export function ModeSelect(props: ModeSelectProps): JSX.Element {
  const t = useT();
  const supported = props.capabilities.permissionModes;
  const current = pickMode(supported, props.value);

  return (
    <div className="m-mode">
      <div className="m-mode__field">
        <select
          id={props.id}
          className="m-select"
          aria-label={t(sharedMessages, 'modeLabel')}
          value={current ?? ''}
          disabled={props.disabled || supported.length === 0}
          onChange={(event) => {
            const next = supported.find((mode) => mode === event.target.value);
            if (next) props.onChange(next);
          }}
        >
          {supported.map((mode) => (
            <option key={mode} value={mode}>
              {t(sharedMessages, MODE_LABEL_KEY[mode])}
            </option>
          ))}
        </select>
      </div>
      <span className="m-mode__hint">
        {current ? t(sharedMessages, MODE_HINT_KEY[current]) : t(sharedMessages, 'modeMissing')}
      </span>
    </div>
  );
}

export interface RequestCardProps {
  item: InboxEntry | undefined;
  kind: 'approval' | 'question';
  summary: string;
  detail?: string | null;
  options: readonly PermissionOption[] | null;
  command?: string | null;
  files?: readonly string[] | null;
  sourceName?: string | null;
  /** 已经放在一张卡片里时用：不再画自己的边框和底色。 */
  plain?: boolean;
  /** 处理中：按钮禁用，避免连点两次。 */
  busy?: boolean;
  outcome?: { state: 'granted' | 'denied' | 'answered' | 'cancelled'; resolution: InboxResolution } | null;
  onPick: (optionId: string) => void;
  /** 直接输入的文字：审批时等于拒绝并反馈（FR-PRM-05）；提问时就是回答。 */
  onText: (text: string) => void;
}

/** 审批卡与提问卡。收件箱与线程详情共用，选项与选项 ID 原样透传（FR-PRM-03）。 */
export function RequestCard(props: RequestCardProps): JSX.Element {
  const t = useT();
  const transport = useTransport();
  const canReply = useTransportSupports('inbox.resolve');
  const item = canReply && !props.outcome ? props.item : undefined;
  const buffer = useMemo(() => requestDraft(transport, item), [transport, transport.session?.id, item]);
  const { text, sending } = useSyncExternalStore(buffer.subscribe, buffer.read);
  const online = useTransportStatus() === 'online';
  const locked = !item || sending || !!props.busy;
  const isApproval = props.kind === 'approval';

  const submitText = (event: FormEvent): void => {
    event.preventDefault();
    if (!text.trim() || locked || !online) return;
    // 回复确认后卡片会移除或改为显示结果。请求失败、回执丢失时保留草稿，重连不自动发出。
    props.onText(text);
  };

  return (
    <div
      className={cx('m-request', `m-request--${props.kind}`, props.plain && 'm-request--plain')}
      aria-busy={props.busy || sending || undefined}
    >
      {props.sourceName ? <Badge tone="info">{t(sharedMessages, 'fromSubagent', { name: props.sourceName })}</Badge> : null}
      <p className="m-request__summary">{props.summary}</p>
      {props.detail ? <p className="m-request__detail">{props.detail}</p> : null}

      {props.command ? (
        <div className="m-request__field">
          <div className="m-request__label">{t(sharedMessages, 'commandLabel')}</div>
          <pre className="m-request__code">
            <code>{props.command}</code>
          </pre>
        </div>
      ) : null}

      {props.files?.length ? (
        <div className="m-request__field">
          <div className="m-request__label">{t(sharedMessages, 'filesLabel')}</div>
          <ul className="m-request__files">
            {props.files.map((file) => (
              <li key={file}>
                <code>{file}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {props.outcome ? (
        <RequestOutcome state={props.outcome.state} resolution={props.outcome.resolution} t={t} />
      ) : !canReply ? <small>{t(sharedMessages, 'readOnlyHere')}</small> : (
        <>
          <div className="m-request__options">
            {props.options?.map((option) => {
              const isDeny = option.behavior === 'deny';
              return (
                <Button
                  key={option.id}
                  variant={isDeny ? 'danger' : option.recommended ? 'primary' : 'secondary'}
                  disabled={locked || !online}
                  onClick={() => props.onPick(option.id)}
                >
                  {option.label}
                  {option.recommended ? <span className="m-request__recommended">{t(sharedMessages, 'recommended')}</span> : null}
                </Button>
              );
            })}
          </div>
          <form className="m-request__feedback" onSubmit={submitText}>
            <Input
              value={text}
              onChange={(event) => buffer.edit(event.target.value)}
              placeholder={t(sharedMessages, isApproval ? 'feedbackPlaceholder' : 'answerPlaceholder')}
              aria-label={t(sharedMessages, isApproval ? 'feedbackPlaceholder' : 'answerPlaceholder')}
              disabled={locked}
              autoComplete="off"
            />
            <Button type="submit" variant="secondary" disabled={locked || !online || !text.trim()} loading={props.busy && !props.options?.length}>
              {t(sharedMessages, 'feedbackButton')}
            </Button>
          </form>
          {!online && <small role="status">{t(sharedMessages, 'replyOffline')}</small>}
        </>
      )}
    </div>
  );
}

function RequestOutcome(props: { state: 'granted' | 'denied' | 'answered' | 'cancelled'; resolution: InboxResolution; t: Translate }): JSX.Element {
  const stateKey: Record<typeof props.state, SharedMessageKey> = {
    granted: 'outcomeGranted',
    denied: 'outcomeDenied',
    answered: 'outcomeAnswered',
    cancelled: 'outcomeCancelled',
  };
  const tone: Record<typeof props.state, Tone> = { granted: 'success', denied: 'danger', answered: 'info', cancelled: 'neutral' };
  return (
    <p className="m-request__outcome">
      <Badge tone={tone[props.state]}>{props.t(sharedMessages, stateKey[props.state])}</Badge>
      {props.state !== 'cancelled' && props.resolution.text ? <span className="m-request__outcome-text">{props.t(sharedMessages, 'outcomeText', { text: props.resolution.text })}</span> : null}
    </p>
  );
}

/** 已等待多久。 */
export function WaitedText(props: { from: number; now: number }): JSX.Element {
  const t = useT();
  const waited = waitedLabel(t, props.from, props.now);
  return <span className="m-waited">{waited}</span>;
}

export function waitedLabel(t: Translate, from: number, now: number): string {
  const minutes = Math.floor((now - from) / 60_000);
  if (minutes < 1) return t(sharedMessages, 'waitedUnderMinute');
  if (minutes < 60) return t(sharedMessages, 'waitedMinute', { value: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t(sharedMessages, 'waitedHour', { value: hours });
  return t(sharedMessages, 'waitedDay', { value: Math.floor(hours / 24) });
}

export function RiskBadge(props: { risk: 'unknown' | 'low' | 'medium' | 'high' }): JSX.Element | null {
  const t = useT();
  if (props.risk === 'unknown') return null;
  if (props.risk === 'low') return null;
  return <Badge tone={props.risk === 'high' ? 'danger' : 'warning'}>{t(sharedMessages, props.risk === 'high' ? 'riskHigh' : 'riskMedium')}</Badge>;
}
