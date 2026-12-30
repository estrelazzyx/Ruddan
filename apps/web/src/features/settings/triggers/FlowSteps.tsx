import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { TriggerStep, TriggerView } from '../../../lib/transport.ts';
import { driverName, effortName, modelName, sameSource, type ModelSource } from '../../threads/models/choice.ts';
import { ModelButton } from '../../threads/models/ModelButton.tsx';
import { newClientId } from '../../threads/shared/format.ts';

export type DraftStep = { id: string; step: TriggerStep };
type Agent = Extract<TriggerStep, { kind: 'agent' }>;

function target(sources: ModelSource[], step: Agent) {
  return sources.find(source => sameSource(source, { driverId: step.driverId, instanceId: step.providerInstanceId ?? null }));
}

export function validSteps(rows: DraftStep[], sources: ModelSource[]) {
  return rows.length <= 7 && rows.every(({ step }, i) =>
    step.kind === 'verify' ? !i || rows[i - 1]?.step.kind === 'agent' :
      !!step.prompt.trim() && (step.kind === 'approval' || !!target(sources, step)));
}

export function stageName(kind: TriggerStep['kind'], en: boolean) {
  if (kind === 'approval') return en ? 'Human review' : '人工确认';
  if (kind === 'verify') return en ? 'Project checks' : '项目验证';
  return en ? 'Agent' : '智能体';
}

const description = (en: boolean) => en ?
  'Wait for the approved project check to pass. If approval is needed, open Changes in the chat.' :
  '等待已核准的项目验证通过。尚未核准时，请打开该对话的「查看变更」处理。';

type Props = {
  rows: DraftStep[];
  change(rows: DraftStep[]): void;
  current?: ModelSource;
  sources: ModelSource[];
  busy: boolean;
};

export function FlowSteps({ rows, change, current, sources, busy }: Props) {
  const en = useLocale() === 'en';
  const canVerify = !rows.length || rows.at(-1)?.step.kind === 'agent';
  function add(step: TriggerStep) {
    if (rows.length < 7) change([...rows, { id: newClientId(), step }]);
  }
  return <details className="m-triggers__steps" data-flow-builder="" open={rows.length > 0 || undefined}>
    <summary>{rows.length ? (en ? 'Next steps' : '后续步骤') + ' · ' + rows.length : (en ? 'Add another step' : '添加后续步骤')}</summary>
    <small>{en ? 'Up to 8 steps in one project. Each agent opens a separate supervised chat. Only the first receives webhook data.' :
      '同一项目最多八步。每位智能体使用独立的监督对话，只有第一步接收 Webhook 原文。'}</small>
    {rows.map(({ id, step }, i) => {
      const selected = step.kind === 'agent' ? target(sources, step) : null;
      const replace = (value: TriggerStep) => change(rows.map(r => r.id === id ? { id, step: value } : r));
      const number = i + 2;
      return <div className="m-triggers__step" key={id} data-flow-step={step.kind}>
        <div className="m-triggers__bar">
          <strong>{number} · {stageName(step.kind, en)}</strong>
          <Button type="button" variant="ghost" size="sm" data-flow-remove=""
            aria-label={en ? 'Remove step ' + number : '移除第 ' + number + ' 步'}
            onClick={() => change(rows.filter(r => r.id !== id))}>{en ? 'Remove' : '移除'}</Button>
        </div>
        {step.kind === 'agent' && (selected ? <div className="m-triggers__agent">
          <ModelButton value={{ ...selected, model: step.model ?? null, effort: step.effort }} current={selected} disabled={busy}
            variant="create" sources={sources} onPick={choice => replace({ kind: 'agent', prompt: step.prompt,
              driverId: choice.driverId, providerInstanceId: choice.instanceId ?? undefined, model: choice.model ?? undefined,
              effort: choice.effort })} />
          <small>{driverName(selected.driverId, en)} · {selected.label}</small>
        </div> : <p role="alert">{en ? 'Account unavailable. Remove this step and select another account.' :
          '账号不可用，请移除此步后重新选择。'}</p>)}
        {step.kind !== 'verify' ? <label>
          {step.kind === 'approval' ? (en ? 'What should the reviewer check?' : '需要人工核对什么？') :
            (en ? 'Instructions for this agent' : '给这位智能体的指令')}
          <textarea className="m-input" rows={2} required maxLength={step.kind === 'agent' ? 8000 : 500}
            value={step.prompt} data-flow-prompt="" onChange={e => replace({ ...step, prompt: e.target.value })} />
        </label> : i && rows[i - 1]?.step.kind !== 'agent' ?
          <p role="alert">{en ? 'Project checks must follow an agent. Remove this step to continue.' : '项目验证需紧接智能体，请移除这一步。'}</p> :
          <small>{description(en)}</small>}
      </div>;
    })}
    {rows.length < 7 && <div className="m-triggers__actions">
      <Button type="button" size="sm" data-flow-add="agent" disabled={!current} onClick={() => current &&
        add({ kind: 'agent', driverId: current.driverId, providerInstanceId: current.instanceId ?? undefined, prompt: '' })}>
        {en ? 'Add agent' : '加智能体'}</Button>
      <Button type="button" size="sm" data-flow-add="approval" onClick={() => add({ kind: 'approval', prompt: '' })}>
        {en ? 'Request review' : '加人工确认'}</Button>
      {canVerify && <Button type="button" size="sm" data-flow-add="verify" onClick={() => add({ kind: 'verify' })}>
        {en ? 'Check project' : '加项目验证'}</Button>}
    </div>}
  </details>;
}

export function ConfirmSteps({ item, en }: { item: TriggerView; en: boolean }) {
  if (!item.steps?.length) return null;
  return <ol className="m-triggers__plan" start={2}>{item.steps.map((step, i) => <li key={i}>
    <strong>{step.kind === 'agent' ? driverName(step.driverId, en) : stageName(step.kind, en)}</strong>
    {step.kind === 'agent' && <small> · {step.providerInstanceId ? item.stepAccounts?.[i] ?? (en ? 'Unavailable' : '账号不可用') :
      (en ? 'Program default' : '沿用程序登录')}{step.model ? ' · ' + modelName(step.model) : ''}
      {step.effort ? ' · ' + effortName(step.effort, en, step.driverId) : ''}</small>}
    {step.kind === 'verify' ? <p>{description(en)}</p> : <p dir="auto" className="m-triggers__prompt">{step.prompt}</p>}
  </li>)}</ol>;
}
