import { AgentMark, Icon } from '../../../app/shell/Icon.tsx';
import { ModelButton } from '../models/ModelButton.tsx';
import { modelSources } from '../models/sources.ts';
import { driverName, modelName, effortName, sameSource, fromThread, type ModelChoice } from '../models/choice.ts';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ProviderSwitchPreview, ProviderTarget, ThreadSummary } from '@marina/contracts';
import { Button, Sheet } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import { MODE_LABEL_KEY } from '../shared/components.tsx';
import { sharedMessages } from '../shared/messages.ts';
import { toTransportError, useIsNarrow, useTransportCall } from '../shared/hooks.ts';
import './ProviderSwitchDialog.css';

export interface Selection {
  target: ProviderTarget;
  preview: ProviderSwitchPreview;
  images: boolean;
}

interface Props {
  thread: ThreadSummary;
  initial: Selection | null;
  preset?: ProviderTarget;
  close: () => void;
  select: (selection: Selection) => void;
}

function Preview({ preview: p, target, revise }: Selection & { revise: () => void }) {
  const en = useLocale() === 'en';
  const t = useT();
  const stats = p.stats;
  const request = en ? { full: 'full', elided: 'shortened', none: 'omitted' }
    : { full: '完整保留', elided: '已节选', none: '未包含' };
  const driver = driverName(target.driverId, en);
  const prefix = target.driverId + ' · ';
  const account = target.instanceId ? (p.label.startsWith(prefix) ? p.label.slice(prefix.length) : p.label)
    : (en ? 'Default' : '默认配置');
  return <section className="m-switch__preview" data-switch-review={p.history} aria-live="polite">
    <div className="m-switch__destination">
      <AgentMark id={target.driverId} size={22} />
      <div>
        <strong>{target.model ? modelName(target.model) : driver}
          {target.effort ? ' · ' + effortName(target.effort, en, target.driverId) : ''}</strong>
        <div>{target.model ? driver + ' · ' : ''}{account}</div>
      </div>
      <button type="button" className="m-switch__adjust" data-switch-revise="" onClick={revise}>
        {en ? 'Edit' : '修改'}
      </button>
    </div>
    <div className={p.mode === 'fullAccess' ? 'm-form__warning' : 'm-switch__permission'}>
      <Icon name="lock" size={14} />{t(sharedMessages, 'modeLabel')} · {t(sharedMessages, MODE_LABEL_KEY[p.mode])}
      {p.mode === 'fullAccess' && (en ? ' · No approval required' : ' · 操作无需逐次确认')}
    </div>
    {p.history === 'native' ? <p>{en
      ? 'Continue the original session with this model. Only your next message will be sent.'
      : '使用新模型续接原会话，只发送你的下一条消息。'}</p>
    : p.context && stats ? <>
      <p>{en ? 'The next message will include this excerpt. Check for private information before sharing.'
        : '发送下一条消息时会附上这段摘录，请先核对隐私信息。'}</p>
      <div className="m-form__hint">
        {en ? 'Original request ' + request[stats.originalRequest] + ' · ' + stats.recentMessages + ' recent messages · ' +
          stats.keyActivities + ' activities · ' + stats.droppedMessages + ' messages omitted'
        : '原始请求' + request[stats.originalRequest] + ' · 近期消息 ' + stats.recentMessages + ' 条 · 活动结果 ' +
          stats.keyActivities + ' 项 · 省略消息 ' + stats.droppedMessages + ' 条'}
      </div>
      <details open>
        <summary>{en ? 'Exact excerpt' : '将要发送的摘录'} · {p.context.length} / {target.maxChars}</summary>
        <pre tabIndex={0} data-switch-excerpt="">{p.context}</pre>
      </details>
      <p className="m-form__hint">{en ? 'The limit applies only to the excerpt.' : '长度限制仅适用于对话摘录。'}</p>
    </> : <p>{en ? 'Start a new session without past messages. This thread will keep its history.'
      : '新会话不会收到之前的对话。你仍能在这里查看原记录。'}</p>}
    <p className="m-form__hint">{en ? 'The working directory stays the same. New attachments and references go to this agent.'
      : '继续使用同一工作目录。新附加的文件与引用也会交给这个智能体。'}</p>
  </section>;
}

/** 预览只读。用户应用选择后，等下一条消息一起提交，离开线程即丢弃选择。 */
export default function ProviderSwitchDialog({ thread, initial, preset, close, select }: Props) {
  const en = useLocale() === 'en';
  const narrow = useIsNarrow();
  const transport = useTransport();
  const adapters = useTransportCall('provider.adapters', {}, []);
  const profiles = useTransportCall('provider.instances', {}, [], transport.supports('provider.instances'));
  const original = fromThread(thread);
  const current = { driverId: thread.driverId, instanceId: thread.provider.instanceId,
    label: thread.provider.label, capabilities: thread.provider.capabilities };
  const start = preset ?? initial?.target;
  const [destination, setDestination] = useState<ModelChoice>(start ?? original);
  const [requestedHistory, setHistory] = useState<ProviderTarget['history']>(start?.history ?? 'auto');
  const [maxChars, setBudget] = useState(start?.maxChars ?? 8192);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<Selection | null>(null);
  const [adjusting, adjust] = useState(false);
  const optionsId = useId();
  const step = useRef<HTMLDivElement>(null);
  const previous = useRef(false);
  useLayoutEffect(() => {
    // 改变步骤后从顶部核对内容，不能继承上一屏的滚动位置或焦点。
    if (previous.current === !!result) return;
    previous.current = !!result;
    const body = step.current?.closest('.m-sheet__body');
    if (body) body.scrollTop = 0;
    step.current?.focus({ preventScroll: true });
  }, [result]);
  const choices = modelSources(adapters.data?.adapters ?? [], profiles.data?.instances ?? [], current, 'switch', en);
  const chosen = choices.find(item => sameSource(item, destination));
  const same = sameSource(original, destination);
  const canResume = same && chosen?.capabilities.supportsResume;
  const history = requestedHistory === 'auto' && !canResume ? 'transfer' : requestedHistory;
  const unchanged = same && thread.model === destination.model && history === 'auto';
  const canLimit = history === 'transfer';
  const loading = profiles.loading || adapters.loading;
  const error = problem || profiles.error?.message || adapters.error?.message;
  const title = result ? (en ? 'Review the switch' : '切换预览')
    : (en ? 'Session & history' : '新会话与历史');
  const reset = () => { setResult(null); setProblem(''); };
  const check = async () => {
    if (busy || !chosen || unchanged) return;
    const { capabilities } = chosen;
    const target = { ...destination, history, maxChars };
    reset();
    setBusy(true);
    try {
      const preview = await transport.call('thread.previewSwitch', { threadId: thread.id, target });
      setResult({ target, preview, images: capabilities.supportsImageInput });
    } catch (err) {
      const issue = toTransportError(err);
      setProblem(!en ? issue.message : issue.code === 'conflict' ? 'Check the conversation, active tasks and destination, then try again.'
        : issue.code === 'not_found' ? 'Check the agent installation and the selected instance on the host.'
        : 'Cannot preview the switch. Check the agent, model and connection.');
    } finally { setBusy(false); }
  };
  return <Sheet open className="m-switch-panel" side={narrow ? 'bottom' : 'right'} onClose={close}
    title={<><Icon name="sliders" size={17} />{title}</>}
    headerAction={<button type="button" className="m-icon-button" aria-label={en ? 'Close' : '关闭'}
      onClick={close}><Icon name="close" /></button>}
    footer={<>
      <Button variant="ghost" data-switch-close="" onClick={close}>{en ? 'Cancel' : '取消'}</Button>
      {result ? <Button variant="primary" data-switch-apply="" onClick={() => select(result)}>
        {en ? 'Use for next message' : '用于下一条消息'}</Button>
      : <Button variant="primary" data-switch-check="" loading={busy} disabled={busy || !chosen || unchanged || loading}
          onClick={() => void check()}>{en ? 'Preview' : '预览切换'}</Button>}
    </>}>
    <div ref={step} tabIndex={-1} role="group" aria-label={title} className="m-switch">
      {result ? <Preview {...result} revise={reset} /> : <>
        <div className="m-switch__from">
          <span>{en ? 'Current' : '当前'}</span>
          <AgentMark id={thread.driverId} />
          <strong>{thread.model ? modelName(thread.model) : driverName(thread.driverId, en)}</strong>
          {current.instanceId && <span>{current.label}</span>}
        </div>
        {loading ? <div role="status">{en ? 'Loading agents…' : '正在加载智能体…'}</div>
          : <div className="m-switch__target">
            <span>{en ? 'Next message' : '下一条消息'}</span>
            <ModelButton current={current} sources={choices} variant="switch" value={destination}
              disabled={busy || !choices.length} onPick={value => { setDestination(value); reset(); }} />
          </div>}
        {chosen?.instanceId && <p className="m-form__hint">{driverName(chosen.driverId, en)} · {chosen.label}</p>}
        {!loading && !chosen && !error && <p className="m-form__warning" role="alert">
          {en ? 'That profile is no longer available. Choose another model or profile.' : '账号配置已不可用，请重新选择模型或账号。'}
        </p>}
        <label className="m-form__field">{en ? 'Conversation history' : '历史对话'}
          <select className="m-select" value={history} disabled={busy} data-switch-history=""
            onChange={e => { reset(); setHistory(e.target.value as ProviderTarget['history']); }}>
            {canResume && <option value="auto">
              {en ? 'Resume or share an excerpt' : '继续原会话，无法续接时带上摘录'}
            </option>}
            <option value="transfer">
              {en ? 'New session with an excerpt' : '新会话，带上摘录'}
            </option>
            <option value="fresh">{en ? 'Start without history' : '新会话，不带历史'}</option>
          </select>
        </label>
        {canLimit && <div>
          <button type="button" data-switch-adjust="" className="m-switch__adjust" aria-expanded={adjusting}
            aria-controls={optionsId} onClick={() => adjust(!adjusting)}>
            {en ? 'Excerpt limit · ' + maxChars + ' characters' : '摘录上限 · ' + maxChars + ' 字符'}
            <Icon name={adjusting ? 'up' : 'down'} size={13} />
          </button>
          <div id={optionsId} hidden={!adjusting}>
            <label className="m-form__field">
              <span className="m-sr">{en ? 'Excerpt limit in characters' : '摘录字符上限'}</span>
              <select className="m-select" value={maxChars} disabled={busy} data-switch-budget=""
                onChange={e => { reset(); setBudget(Number(e.target.value)); }}>
                {[512, 2048, 8192, 16384, 32768].map(n => <option key={n}>{n}</option>)}
              </select>
            </label>
          </div>
        </div>}
        {!unchanged && !loading && chosen && !error && <p className="m-form__hint">
          {en ? 'Nothing is shared or changed until you send your next message.' : '预览不会发送消息。确认后，发送下一条消息时才会切换。'}
        </p>}
        {unchanged && !loading && <p className="m-form__hint">{en ? 'Choose another model or a new session.'
          : '请选择其他模型或开启新会话。'}</p>}
        {error && <div className="m-error" role="alert">{error}
          {(profiles.error || adapters.error) && <Button type="button" onClick={() => {
            if (profiles.error) profiles.reload();
            if (adapters.error) adapters.reload();
          }}>{en ? 'Retry' : '重试'}</Button>}
        </div>}
      </>}
    </div>
  </Sheet>;
}
