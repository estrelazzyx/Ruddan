import { useEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ImListing, ImBinding, ImMethods } from '../../../lib/transport.ts';
import { modelName, driverName, effortName } from '../../threads/models/choice.ts';
import { useTransportCall } from '../../threads/shared/hooks.ts';
import { platforms, rev } from './BotEditor.tsx';
import type { OfflineItem } from './route.ts';

type Decision = ImMethods['im.resolveOffline']['params'];
type Review = { item: OfflineItem; bot: ImBinding; key: string };
interface Controls {
  busy: boolean;
  resolve: (decision: Decision) => void;
}
const stamp = (at: number, en: boolean) => new Date(at).toLocaleString(en ? 'en' : 'zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

// 仅由本机用户逐条展开。切换机器人、绑定版本、任务或退出设置时，卸载正文和操作按钮。
function Inspect({ entry, resolve, busy, dismiss }: Controls & {entry: Review; dismiss: () => void}) {
  const { item, bot } = entry;
  const en = useLocale() === 'en';
  const panel = useRef<HTMLDivElement>(null);
  const args = { ...rev(bot), inputId: item.id };
  const profiles = useTransportCall('provider.instances', {}, [], !!bot.providerInstanceId);
  const account = bot.providerInstanceId
    ? profiles.data?.instances.find(p => p.id === bot.providerInstanceId && p.driverId === bot.driverId)?.label
    : (en ? 'Default account' : '默认账号');
  const { data, error, refreshing, reload } = useTransportCall('im.inspectOffline', args, [bot.id, bot.revision, item.id]);
  useEffect(() => { panel.current?.focus({preventScroll: true}); panel.current?.scrollIntoView({block:'nearest'}); }, []);
  const decide = (decision: Decision['decision']) => {
    if (busy || refreshing) return;
    if (decision === 'start' && (!data || error || !account || profiles.refreshing || item.expiresAt <= Date.now())) return;
    if (decision === 'discard' && !window.confirm(en
      ? 'Discard this offline task? The bot will reply in the original chat that it did not run. The reply omits task details.'
      : '丢弃这条离线任务？机器人会在原会话回复任务已丢弃、未启动，不含任务内容。')) return;
    resolve({ ...args, decision });
    dismiss();
  };
  return <div className="m-bots__inspect" data-bot-inspect="" ref={panel} tabIndex={-1}>
    {error ? <div role="alert">
      {en ? 'Task unavailable. Check the bot and refresh.' : '无法核对任务，请检查机器人状态或刷新。'}
      <Button type="button" size="sm" disabled={busy} onClick={reload}>{en ? 'Retry' : '重试'}</Button>
    </div> : !data || refreshing ? <p role="status">{en ? 'Loading…' : '正在读取…'}</p> : <>
      <p>{en ? 'From' : '发起人'} <bdi>{data.actor}</bdi> · {en ? 'Chat' : '会话'} <bdi>{data.chatId}</bdi>
        {data.topicId && <> · {en ? 'Topic' : '话题'} <bdi>{data.topicId}</bdi></>}</p>
      <pre data-bot-prompt="" dir="auto" tabIndex={0}>{data.prompt}</pre>
      <p>{en ? 'Project' : '项目'} <code dir="auto">{bot.projectId}</code></p>
      <p>{en ? 'Account' : '账号'} {account
        ? <bdi data-offline-account="">{account}</bdi> : profiles.refreshing
        ? <span role="status">{en ? 'Checking…' : '正在核对…'}</span>
        : <span role="alert">{en ? 'Unavailable' : '无法确认'}
            <Button size="sm" type="button" onClick={profiles.reload}>{en ? 'Retry' : '重试'}</Button>
          </span>}</p>
      <p>{driverName(bot.driverId, en)} · {bot.model ? modelName(bot.model) : en ? 'Default model' : '默认模型'}
        {bot.effort && ' · ' + effortName(bot.effort,en,bot.driverId)} · {en ? 'Supervised' : '监督模式'}</p>
      <p className="m-form__hint">{en
        ? 'Check the task and project. Starting a chat uses this account’s quota.'
        : '请核对任务内容和项目。启动后会新建对话并消耗所选账号的额度。'}</p>
    </>}
    <div className="m-bots__buttons">
      {data && !error && !refreshing && account && !profiles.refreshing && <Button data-offline-start="" type="button" variant="primary" disabled={busy || refreshing}
        onClick={() => decide('start')}>{en ? 'Confirm and start' : '确认并启动'}</Button>}
      <Button type="button" data-offline-discard="" disabled={busy || refreshing}
        onClick={() => decide('discard')}>{en ? 'Discard' : '丢弃'}</Button>
    </div>
  </div>;
}

export function PendingTasks({ info, busy, resolve }: Controls & {info: ImListing}) {
  const en = useLocale() === 'en';
  const [open, select] = useState('');
  const [now, tick] = useState(Date.now);
  const entries: Review[] = [];
  for (const item of info.offline ?? []) {
    const bot = info.bindings.find(b => b.id === item.bindingId);
    if (bot?.enabled && bot.relay && item.expiresAt > now) {
      entries.push({ item, bot, key: [bot.id, bot.revision, item.id].join('/') });
    }
  }
  const expires = Math.min(...entries.map(entry => entry.item.expiresAt));
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const time = () => tick(Date.now());
    const timer = setTimeout(time, Math.max(0, expires - Date.now() + 1));
    document.addEventListener('visibilitychange', time);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', time); };
  }, [expires]);
  if (!entries.length) return null;
  return <section className="m-bots__pending" data-bot-offline="" aria-label={en ? 'Offline tasks' : '离线任务'}>
    <strong>{en ? 'Offline tasks for review' : '离线任务待核对'} · {entries.length}</strong>
    <p className="m-form__hint">{en
      ? 'These tasks have not started. Review each one within 24 hours of receipt.'
      : '任务尚未启动。请在收到后的 24 小时内逐条核对。'}</p>
    {entries.map(entry => {
      const { bot, item, key } = entry;
      const expanded = open === key;
      return <div key={key} className="m-bots__hold" data-offline-item={item.id}>
        <div className="m-bots__head">
          <div><bdi>{bot.name}</bdi> · {platforms(en)[bot.platform]}
            <small>{stamp(item.receivedAt,en)} {en ? 'received' : '收到'} · {stamp(item.expiresAt,en)} {en ? 'expires' : '到期'}</small>
          </div>
          <Button size="sm" type="button" data-offline-review="" disabled={busy} aria-expanded={expanded}
            onClick={() => select(expanded ? '' : key)}>
            {expanded ? en ? 'Hide' : '收起' : en ? 'Review' : '核对任务'}
          </Button>
        </div>
        {expanded && <Inspect entry={entry} busy={busy} resolve={resolve} dismiss={() => select('')}/>}
      </div>;
    })}
  </section>;
}
