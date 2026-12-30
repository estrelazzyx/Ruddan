import { useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { ModelButton } from '../threads/models/ModelButton.tsx';
import { driverName, effortName, modelName, type ModelChoice } from '../threads/models/choice.ts';
import { useModelPreferences } from './preferences/useModelPreferences.ts';

type Preferences = ReturnType<typeof useModelPreferences>;
const automatic = (en: boolean) => en ? 'Use program login' : '沿用程序登录';

export function ProviderDefault({ models, accounts }: { models: Preferences; accounts: boolean }) {
  const en = useLocale() === 'en';
  const { current, sources, choice, account, memory, busy, refresh, failed, save, unavailable } = models;
  if (!models.enabled && !accounts) return null;
  return <div className="m-provider-default" data-default-agent="">
    {models.enabled && <div className="m-provider-default__line">
      <div>
        <h3>{en ? 'Default for new chats' : '新对话默认使用'}</h3>
        <small>{failed ? (en ? 'Could not load agents' : '读取智能体失败')
          : !busy && current && !unavailable
            ? [driverName(current.driverId, en), account?.label ?? automatic(en)].join(' · ')
            : busy ? (en ? 'Loading…' : '正在读取…') : en ? 'Choose an available agent' : '请选择可用的智能体'}</small>
      </div>
      {failed ? <Button size="sm" onClick={refresh}>{en ? 'Retry' : '重试'}</Button> :
        current && <ModelButton variant="create" current={current} sources={sources} disabled={busy}
          value={choice && !unavailable ? choice : { driverId: current.driverId, model: null, instanceId: null }}
          onPick={next => save({ choice: next })} />}
    </div>}
    {memory && <p role="status">{en ? 'Saved in this tab only.' : '存储受限，仅此标签页有效。'}</p>}
    {unavailable && !busy && !failed && <p role="alert">{en ? 'Your saved model or account is unavailable.' : '之前选用的模型或账号已不可用。'}</p>}
    <div className="m-provider-links">
      {accounts && <Link to="/settings?panel=instances" data-provider-accounts="">{en ? 'Manage accounts' : '管理账号'}</Link>}
      <Link to="/settings?panel=chat">{en ? 'Chat settings' : '聊天偏好'}</Link>
      {choice && <button type="button" data-clear-provider="" onClick={() => save({choice:null})}>{en ? 'Reset to automatic' : '恢复自动选择'}</button>}
    </div>
  </div>;
}

export function AgentModels({ models, driver, accounts, disabled }: {
  models: Preferences; driver: string; accounts: boolean; disabled: boolean;
}) {
  const en = useLocale() === 'en';
  const { choice, rows, sources, busy, save } = models;
  const [draft, setDraft] = useState<ModelChoice | null>(null);
  const options = sources.filter(s => s.driverId === driver);
  const caps = rows.find(r => r.id === driver)?.capabilities;
  const current = options.find(s => s.instanceId === (draft?.instanceId ?? (draft ? null : choice?.instanceId))) ?? options[0];
  if (!current || !caps || busy || models.failed) return null;
  const selected = choice?.driverId === driver && !models.unavailable ? choice : null;
  const value = draft ?? selected ?? { driverId: driver, model: null, instanceId: current.instanceId };
  const missing = value.instanceId !== current.instanceId;
  const chosen = !!selected && selected.instanceId === value.instanceId && selected.model === value.model && selected.effort === value.effort;
  const abilities = [en ? 'Chat' : '对话', caps.supportsPlan && (en ? 'Plan' : '计划模式'),
    caps.supportsTurnEffort && (en ? 'Effort by model' : '按模型选强度'), caps.supportsSubagents && (en ? 'Subagents' : '子智能体')].filter(Boolean);
  const title = [value.model && modelName(value.model),value.effort && effortName(value.effort,en,driver)].filter(Boolean).join(' · ');
  return <div className="m-agent-options" data-agent-options={driver} data-setting={'model-' + driver}>
    <p className="m-form__hint">{abilities.join(' · ')}</p>
    <div className="m-provider-default__line">
      <b>{en ? 'Account & model' : '账号与模型'}</b>
      <ModelButton variant="create" current={current} sources={options} disabled={disabled}
        value={missing ? { driverId: driver, model:null, instanceId:current.instanceId } : value} onPick={setDraft} />
    </div>
    <small>{current.instanceId ? current.label : automatic(en)}{title && ' · ' + title}</small>
    {missing && <p role="alert">{en ? 'Select a current account before saving.' : '原账号已不可用，保存前请重新选择。'}</p>}
    <div className="m-provider-links">
      <button type="button" data-provider-make-default={driver} disabled={chosen || missing || disabled} onClick={() => {
        save({choice:value}); setDraft(null);
      }}>{chosen ? en ? 'Default for new chats' : '已是新对话默认选择' : en ? 'Use for new chats' : '设为新对话默认'}</button>
      {accounts && <Link to={'/settings?panel=instances&agent=' + encodeURIComponent(driver)} data-agent-accounts={driver}>
        {en ? 'Manage accounts' : '管理该提供方的账号'}</Link>}
    </div>
  </div>;
}
