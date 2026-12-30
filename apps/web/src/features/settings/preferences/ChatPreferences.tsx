import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { ModelButton } from '../../threads/models/ModelButton.tsx';
import { driverName } from '../../threads/models/choice.ts';
import { chatDefaultsKey, type NewChatDefaults } from '../../threads/models/defaults.ts';
import { useModelPreferences } from './useModelPreferences.ts';
import { SettingRow, rowSelectProps } from '../Row.tsx';
import { PreferencesGroup, Option } from './controls.tsx';

function ChatDefaults({ storage }: { storage: string }) {
  const en = useLocale() === 'en';
  const { current, sources, memory, busy, account, choice, unavailable, mode, save, clear, failed, refresh } =
    useModelPreferences(storage, 'chat');
  return <>
    <SettingRow setting="defaultModel" label={en ? 'Default model & effort' : '默认模型与推理强度'}
      hint={choice ? driverName(choice.driverId, en) + (account ? ' · ' + account.label : '') :
        en ? 'Using the first available chat agent.' : '当前自动选择可用的对话智能体。'}>
      {() => current ? <ModelButton variant="create" current={current}
        sources={sources}
        value={choice && !unavailable ? choice : { driverId: current.driverId, model: null, instanceId: null }}
        onPick={next => save({ choice: next })} disabled={busy} /> :
        <span role="status" className="m-form__hint">{busy ? (en ? 'Loading…' : '正在读取…') :
          en ? 'No chat agents available' : '暂无对话智能体'}</span>}
    </SettingRow>
    {failed && <button className="m-action-link" onClick={refresh}>{en ? 'Reload agents and accounts' : '重新读取智能体与账号'}</button>}
    {unavailable && !busy && !failed && <p role="alert" className="m-form__warning">
      {en ? 'The saved model or account is unavailable. Select a replacement or reset.' : '原有模型或账号不可用。请重新选择或恢复自动选择。'}
    </p>}
    <SettingRow setting="defaultWork" label={en ? 'Starting mode' : '默认工作方式'}
      hint={en ? 'An unsupported mode needs your confirmation before sending.' : '所选智能体不支持时，需要手动改选再发送。'}>
      {id => <select {...rowSelectProps(id, true)} className="m-select" value={mode}
        onChange={e => save({ mode: e.currentTarget.value as NewChatDefaults['mode'] })}>
        <option value="chat">{en ? 'Chat' : '对话'}</option>
        <option value="plan">{en ? 'Plan' : '计划'}</option>
        <option value="goal">{en ? 'Goal' : '目标'}</option>
      </select>}
    </SettingRow>
    {(choice || mode !== 'chat') && <button type="button" className="m-action-link m-prefs__reset" data-clear-model=""
      onClick={clear}>{en ? 'Reset model and mode' : '恢复自动选择模型和普通对话'}</button>}
    {memory && <p role="status" className="m-form__hint">{en ? 'Saved in this tab only.' : '存储受限，仅此标签页有效。'}</p>}
  </>;
}

export function ChatPreferences() {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const key = chatDefaultsKey(transport);
  const canStart = transport.supports('thread.create') && transport.supports('provider.adapters');
  return <PreferencesGroup name="chat" title={en ? 'Chat' : '聊天'}>
    {canStart && <>
      <p className="m-form__hint">{en ? 'Applies to new chats on this device in this environment. Current chats keep their model.'
        : '只用于这台设备在当前环境新建的对话，已有对话保留原模型。'}</p>
      {key ? <ChatDefaults key={key} storage={key} /> :
        <p role="status">{en ? 'Connect to set your default model.' : '连接环境后即可设置默认模型。'}</p>}
    </>}
    <h3>{en ? 'Sending messages' : '发送消息'}</h3>
    <Option name="sendKey" label={en ? 'Send shortcut' : '发送快捷键'}
      hint={en ? 'Auto uses Enter in chats and ⌘/Ctrl + Enter in the new chat dialog. Shift + Enter and mobile Return add a line.'
        : '自动模式下对话按回车发送，新建弹窗用 ⌘ / Ctrl + Enter。Shift + Enter 和手机回车始终换行。'}
      labels={en ? ['Auto', 'Enter', '⌘ / Ctrl + Enter'] : ['自动', '回车发送', '⌘ / Ctrl + Enter']} />
    <Option name="followUp" label={en ? 'While an agent is working' : '智能体运行中追加消息'}
      hint={en ? 'When both actions are available. You can override this in the composer.' : '同时支持引导和排队时使用，也可在输入框临时切换。'}
      labels={en ? ['Steer now', 'Queue for next turn'] : ['立即引导', '排到下一轮']} />
    <h3>{en ? 'Child chats' : '子对话'}</h3>
    <Option name="childOpen" label={en ? 'Open child chats' : '子对话打开方式'}
      hint={en ? 'Applies to the sidebar, chat list and Quick Open on this device. On narrow screens a panel opens over the parent chat.'
        : '用于本设备的项目侧栏、对话列表和快找。选择并排时，手机会在主对话上方打开可收起的面板。'}
      labels={en ? ['Beside parent chat', 'In their own page'] : ['与主对话并排', '单独打开']} />
  </PreferencesGroup>;
}
