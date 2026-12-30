import { useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { openListedThread } from '../../../lib/thread-return.ts';
import type { TriggerFlow, TriggerMethods } from '../../../lib/transport.ts';
import { driverName, modelName, effortName } from '../../threads/models/choice.ts';
import { stageName } from './FlowSteps.tsx';
import { stateName } from './labels.ts';

type Input = TriggerMethods['trigger.decide']['params'];
export type GateProps = { busy: boolean; decide(input: Input): Promise<boolean> };

function Gate({ id, pending, busy, decide }: GateProps & {
  id: string; pending: NonNullable<TriggerFlow['pending']>;
}) {
  const en = useLocale() === 'en';
  const [choice, choose] = useState<'proceed' | 'deny' | null>(null);
  const [received, ack] = useState(false);
  async function submit(decision: Input['decision']) {
    ack(false);
    ack(await decide({ runId: id, token: pending.token, decision }));
  }
  if (pending.kind === 'verify') return <div className="m-triggers__gate" data-flow-gate="verify">
    <p>{en ? 'Waiting for a passing project check. Open Changes in this chat to review the command and results.' :
      '等待项目验证通过。可打开本次对话的「查看变更」，核对命令和结果。'}</p>
    <Button size="sm" disabled={busy} data-flow-decision="check" onClick={() => submit('check')}>
      {en ? 'Check results again' : '重新核对结果'}</Button>
    {received && <small data-flow-reviewed="" role="status">{en ? 'Checked. No current result is available yet.' :
      '已核对，暂无可用的验证结果。'}</small>}
  </div>;
  const proceed = choice === 'proceed';
  return <div className="m-triggers__gate" data-flow-gate="approval">
    <p dir="auto" className="m-triggers__prompt">{pending.prompt}</p>
    {received ? <small role="status">{en ? 'Response received.' : '已收到答复。'}</small> : choice ? <>
      <small>{proceed ? (en ? 'Continue this run? Tool requests still need separate approval.' : '继续这次工作流？工具请求仍需另外审批。') :
        (en ? 'Stop here? The remaining steps of this run will be cancelled.' : '在此结束？本次工作流的后续步骤将取消。')}</small>
      <div className="m-triggers__actions">
        <Button size="sm" variant={proceed ? 'primary' : 'danger'} data-flow-decision={choice} disabled={busy}
          onClick={() => { choose(null); submit(choice); }}>{proceed ? (en ? 'Confirm and continue' : '确认继续') :
            (en ? 'Confirm rejection' : '确认拒绝')}</Button>
        <Button size="sm" data-flow-cancel="" disabled={busy} onClick={() => choose(null)}>{en ? 'Cancel' : '取消'}</Button>
      </div>
    </> : <div className="m-triggers__actions">
      <Button size="sm" data-flow-choice="proceed" disabled={busy} onClick={() => choose('proceed')}>{en ? 'Continue' : '继续'}</Button>
      <Button size="sm" data-flow-choice="deny" disabled={busy} onClick={() => choose('deny')}>{en ? 'Reject' : '拒绝'}</Button>
    </div>}
  </div>;
}

export function FlowProgress({ id, flow, remember, ...gate }: GateProps & {
  id: string; flow: TriggerFlow; remember(row: string): void;
}) {
  const en = useLocale() === 'en';
  const stage = flow.trace.length;
  const last = flow.trace[stage - 1]!;
  return <div className="m-triggers__flow" data-flow-progress="">
    <details>
      <summary>{en ? 'Step ' + stage + ' of ' + flow.total : '第 ' + stage + ' 步，共 ' + flow.total + ' 步'}
        {' · '}{last.driverId ? driverName(last.driverId, en) : stageName(last.kind, en)}</summary>
      <ol className="m-triggers__plan">{flow.trace.map(({ kind, state, threadId, driverId, model, effort }, index) => {
        const name = driverId ? driverName(driverId, en) : stageName(kind, en);
        const text = name + ' · ' + stateName(state, en);
        const row = id + '-' + index;
        return <li key={index}>{kind === 'agent' && threadId ?
          <Link to={'/threads/' + encodeURIComponent(threadId) + '?from=triggers'}
            data-trigger-row={row} onClick={e => { if (openListedThread(e)) remember(row); }}>
            {text} · {en ? 'Open chat' : '查看对话'}
          </Link> : text}
          {(model || effort) && <small>{[model && modelName(model), effort && effortName(effort, en, driverId)]
            .filter(Boolean).join(' · ')}</small>}</li>;
      })}</ol>
    </details>
    {flow.remainingCancelled && (last.state === 'running' || last.state === 'waiting') &&
      <p className="m-form__hint" data-flow-remainder="" role="status">
        {en ? 'Later steps are cancelled. Open the chat to respond or stop the current step.'
          : '后续步骤已取消。当前步骤仍在进行，可打开对话处理请求或停止任务。'}
      </p>}
    {flow.pending && <Gate key={flow.pending.token} id={id} pending={flow.pending} {...gate} />}
  </div>;
}
