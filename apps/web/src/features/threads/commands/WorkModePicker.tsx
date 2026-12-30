import type { WorkMode } from '@marina/contracts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import './WorkMode.css';

interface Options {
  value: WorkMode;
  change: (mode: WorkMode) => void;
  plan: boolean;
  disabled?: boolean;
}

export function WorkModePicker({ value, change, plan, disabled }: Options) {
  const en = useLocale() === 'en';
  const labels = en ? { chat: 'Chat', goal: 'Goal', plan: 'Plan' } : { chat: '对话', goal: '目标', plan: '计划' };
  const title = en ? 'Work mode' : '工作方式';
  return <label className="m-work-mode" data-mode={value} title={title}>
    <span aria-hidden="true">{labels[value]}</span><Icon name="down" size={12}/>
    <select data-work-mode="" aria-label={title} value={value} disabled={disabled}
      onChange={e => change(e.currentTarget.value as WorkMode)}>
      <option value="chat">{en ? 'Chat' : '普通对话'}</option>
      <option value="goal">{en ? 'Goal · Keep an objective across turns' : '目标 · 持续围绕一个目标'}</option>
      {(plan || value === 'plan') && <option value="plan" disabled={!plan}>
        {en ? 'Plan · Review before starting' : '计划 · 确认方案后再执行'}
      </option>}
    </select>
  </label>;
}

export function modePrompt(mode: WorkMode, en: boolean, revising = false) {
  if (mode === 'plan') return revising
    ? (en ? 'What should change in the plan?' : '想怎样修改计划？')
    : (en ? 'Describe the task. Review the plan first.' : '描述需求，先生成计划，确认后再执行');
  if (mode === 'goal') return en ? 'Set a goal and how to verify it…' : '写下目标和验收标准，后续对话会沿用这个目标';
  return en ? 'Message · / for commands' : '输入消息，/ 查看指令';
}

export function modeError(value: WorkMode, enabled: boolean, plan: boolean, text: string, en: boolean) {
  if (value !== 'chat' && !enabled) return en ? 'Reconnect to use this mode.' : '请重新连接以使用此模式';
  if (value === 'plan' && !plan) return en
    ? 'Use a plan-capable agent with supervised permissions, or switch to Chat.'
    : '请换用支持计划的智能体并使用监督权限，或切回对话';
  if (value === 'goal' && text.trim().length > 4096) return en ? 'Use at most 4096 characters for a goal.' : '目标最多 4096 个字符';
  return null;
}

// 即使键入完整的模式指令后菜单已关闭，也不能把它当普通任务执行。
export { pendingModeCommand } from "./slash.ts";
