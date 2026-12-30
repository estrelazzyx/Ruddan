import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import type { TriggerListing, TriggerMethods, TriggerView, TriggerWhen } from '../../../lib/transport.ts';
import { managedChoices } from '../managedChoices.ts';
import { FlowSteps, validSteps, type DraftStep } from './FlowSteps.tsx';
import { driverName, sameSource, type ModelChoice } from '../../threads/models/choice.ts';
import { ModelButton } from '../../threads/models/ModelButton.tsx';
import { newClientId } from '../../threads/shared/format.ts';
import { useTransportCall } from '../../threads/shared/hooks.ts';
import { instant, version } from './labels.ts';

type Save = TriggerMethods['trigger.save']['params'];
type Props = {
  info: TriggerListing;
  original?: TriggerView;
  busy: boolean;
  save(input: Save): void;
  cancel(): void;
};
type Missed = Extract<TriggerWhen, { kind: 'interval' }>['misfire'];

export function TriggerEditor({ info, original, save, cancel, busy }: Props) {
  const en = useLocale() === 'en';
  const client = useTransport();
  const projects = useTransportCall('project.list', {}, []);
  const drivers = useTransportCall('provider.adapters', {}, []);
  const profiles = useTransportCall('provider.instances', {}, []);
  const [root, choose] = useState(original?.projectId ?? '');
  const [agent, select] = useState<ModelChoice | null>(original ? {
    driverId: original.driverId, instanceId: original.providerInstanceId ?? null, model: original.model ?? null, effort: original.effort,
  } : null);
  const choices = managedChoices(drivers.data?.adapters ?? [], profiles.data?.instances ?? [], en);
  const [steps, setSteps] = useState<DraftStep[]>(() => (original?.steps ?? []).map(step => ({ id: newClientId(), step })));
  const stepsReady = validSteps(steps, choices);
  const current = agent ? choices.find(c => sameSource(c, agent)) : choices[0];
  const project = projects.data?.projects.find(p => p.id === root);
  const titles = new Map<string, number>();
  for (const p of projects.data?.projects ?? []) titles.set(p.title, 1 + (titles.get(p.title) ?? 0));
  const failed = projects.error || drivers.error || profiles.error;
  const initial = original?.when;
  const schedule = initial && initial.kind !== 'webhook' ? initial : null;
  const [name, setName] = useState(original?.name ?? '');
  const [prompt, setPrompt] = useState(original?.prompt ?? '');
  const [kind, setKind] = useState<TriggerWhen['kind']>(initial?.kind ?? 'interval');
  const [minutes, period] = useState(String(initial?.kind === 'interval' ? initial.minutes : 60));
  const [expression, cron] = useState(initial?.kind === 'cron' ? initial.expression : '0 9 * * 1-5');
  const [zone, timeZone] = useState(initial?.kind === 'cron' ? initial.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [missed, policy] = useState<Missed>(schedule?.misfire ?? 'skip');
  const [count, cap] = useState(String(schedule?.maxCatchUp ?? 3));
  const [seconds, timeout] = useState(String((original?.precheckTimeoutMs ?? 5000) / 1000));
  const [signed, sign] = useState(initial?.kind !== 'webhook' || initial.signed);
  const [secret, key] = useState('');
  const [limit, rate] = useState(String(initial?.kind === 'webhook' ? initial.ratePerMinute : 6));
  const [preview, show] = useState<string>('');
  const [loading, load] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const request = useRef(0);
  const command = useRef('');
  const webhook = kind === 'webhook';
  const hasKey = !!original?.keyReady;
  useLayoutEffect(() => {
    title.current?.focus({ preventScroll: true });
    title.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  function resetTime() { request.current++; show(''); load(false); }
  function timing(): TriggerWhen {
    const missedRuns = { misfire: missed, maxCatchUp: missed === 'catchUp' ? Number(count) : 3 };
    if (kind === 'webhook') return { kind, signed, ratePerMinute: Number(limit) };
    return kind === 'interval' ? { kind, minutes: Number(minutes), ...missedRuns } :
      { kind, expression: expression.trim(), timeZone: zone.trim(), ...missedRuns };
  }
  async function previewTimes() {
    const id = ++request.current;
    const when = timing();
    load(true);
    try {
      const { times } = await client.call('trigger.preview', { when });
      if (id !== request.current) return;
      const tz = when.kind === 'cron' ? when.timeZone : undefined;
      show(times.map(at => instant(at, en, tz)).join(' · '));
    } catch {
      if (id === request.current) show(en ? 'Check the interval, cron, time zone and catch-up limit.' : '请检查间隔、cron、时区和补跑次数。');
    } finally { if (id === request.current) load(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!current || !project || busy || failed || !stepsReady) return;
    command.current ||= newClientId();
    save({ commandId: command.current, edit: original && version(original),
      secret: webhook && signed && secret ? secret : undefined,
      rule: { name, prompt, projectId: project.id, environmentId: info.environmentId,
        driverId: current.driverId, providerInstanceId: current.instanceId ?? undefined, model: agent?.model ?? undefined,
        effort: agent?.effort, steps: steps.length ? steps.map(r => r.step) : undefined,
        when: timing(), precheckTimeoutMs: Math.round(1000 * Number(seconds)) } });
  }

  return <form className="m-triggers__form" data-trigger-editor="" onSubmit={submit} autoComplete="off"
    onChange={() => { command.current = ''; }}>
    <div className="m-triggers__bar">
      <h3 tabIndex={-1} ref={title}>{original ? (en ? 'Edit task' : '编辑任务') : (en ? 'New task' : '新建任务')}</h3>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={cancel}>{en ? 'Cancel' : '取消'}</Button>
    </div>
    <fieldset disabled={busy}>
      <label>{en ? 'Task name' : '任务名称'}
        <Input required data-trigger-name="" maxLength={64} value={name} onChange={e => setName(e.target.value)}
          placeholder={en ? 'Daily review' : '每日检查'} />
      </label>
      <label>{en ? 'Instructions for the agent' : '给智能体的指令'}
        <textarea required data-trigger-prompt="" className="m-input" rows={3} maxLength={8000}
          value={prompt} onChange={e => setPrompt(e.target.value)} />
      </label>
      <div className="m-triggers__grid">
        <label>{en ? 'Project' : '项目'}<select required className="m-select" data-trigger-project="" value={root}
          onChange={e => choose(e.target.value)}>
          <option value="">{en ? 'Choose an open project' : '选择已打开的项目'}</option>
          {projects.data?.projects.map(p => <option key={p.id} value={p.id}>
            {p.title}{titles.get(p.title)! > 1 ? ' · ' + p.root : ''}
          </option>)}
        </select></label>
        <div className="m-triggers__agent">
          <span>{en ? 'Agent and model' : '智能体与模型'}</span>
          {current && <><ModelButton value={agent ?? { ...current, model: null }} current={current} disabled={busy}
            variant="create" sources={choices} onPick={v => { command.current = ''; select(v); }} />
            <small>{driverName(current.driverId, en)} · {current.label}</small></>}
          {!current && !drivers.loading && !profiles.loading && (agent ?
            <Button type="button" size="sm" onClick={() => { command.current = ''; select(null); }}>{en ? 'Choose another account' : '重新选择账号'}</Button> :
            <span role="alert">{en ? 'A supervised agent is required.' : '需要支持监督模式的智能体。'}</span>)}
        </div>
      </div>
      {failed && <div role="alert">{en ? 'Could not load projects or agents.' : '未能读取项目或智能体。'}
        <Button type="button" size="sm" onClick={() => { projects.reload(); drivers.reload(); profiles.reload(); }}>{en ? 'Retry' : '重试'}</Button></div>}
      {projects.data && !projects.data.projects.length && <Link to="/welcome">{en ? 'Open a project' : '先打开项目'}</Link>}
      {project && <code>{project.root}</code>}
      <div className="m-triggers__grid">
        <label>{en ? 'Start task' : '触发方式'}
          <select className="m-select" data-trigger-kind="" value={kind}
            onChange={e => { resetTime(); key(''); setKind(e.target.value as TriggerWhen['kind']); }}>
            <option value="interval">{en ? 'At an interval' : '固定间隔'}</option>
            <option value="cron">{en ? 'Cron schedule' : '按日历运行（cron）'}</option>
            <option value="webhook">Webhook</option>
          </select>
        </label>
        {kind === 'interval' && <label>{en ? 'Minutes between runs' : '间隔分钟数'}
          <Input required type="number" min={1} max={525600} value={minutes} data-trigger-minutes=""
            onChange={e => { resetTime(); period(e.target.value); }} /></label>}
        {kind === 'cron' && <>
          <label>{en ? 'Minute, hour, day, month, weekday' : '分、时、日、月、周'}
            <Input required dir="ltr" maxLength={256} data-trigger-cron="" value={expression}
              onChange={e => { resetTime(); cron(e.target.value); }} /></label>
          <label>{en ? 'Time zone' : '时区'}<Input required dir="ltr" maxLength={80} data-trigger-zone=""
            value={zone} onChange={e => { resetTime(); timeZone(e.target.value); }} /></label>
        </>}
        {webhook && <label>{en ? 'Events per minute' : '每分钟最多接收'}
          <Input required type="number" min={1} max={60} value={limit} onChange={e => rate(e.target.value)} /></label>}
      </div>
      {webhook ? <>
        <label className="m-triggers__check"><input type="checkbox" data-trigger-signed="" checked={signed}
          onChange={e => { sign(e.target.checked); key(''); }} />{en ? 'Verify HMAC-SHA256 signatures' : '验证 HMAC-SHA256 签名'}</label>
        {signed ? <label>{en ? 'Signing secret' : '签名密钥'}
          <Input type="password" autoComplete="new-password" data-trigger-key="" value={secret} minLength={16} maxLength={256}
            required={!hasKey} onChange={e => key(e.target.value)} />
          <small>{hasKey ? (en ? 'Leave blank to keep the current key.' : '留空沿用当前密钥。') :
            (en ? '16–256 printable ASCII characters without spaces. Stored separately on this host.' : '16 至 256 个可见 ASCII 字符，不含空格。单独保存在本机。')}</small>
        </label> : <p className="m-form__warning">{en ? 'Local use only. Any local process with this address can start a task. Never forward it.' :
          '仅限本机。知道此地址的本机进程都可发起任务，请勿对外转发。'}</p>}
        <small>{en ? 'The agent receives the event as untrusted reference material. Do not send secrets.' :
          '事件正文只作为不可信资料交给智能体，请勿发送密钥等敏感信息。'}</small>
      </> : <>
        <div className="m-triggers__bar">
          <small>{kind === 'interval' ? (en ? 'The interval starts when enabled.' : '从启用时起计算间隔。') : zone}</small>
          <Button size="sm" type="button" data-trigger-preview="" disabled={loading} onClick={() => void previewTimes()}>
            {en ? 'Preview next 3 runs' : '预览最近 3 次时间'}
          </Button>
        </div>
        {preview && <p data-trigger-times="" role="status">{preview}</p>}
        <div className="m-triggers__grid">
          <label>{en ? 'If the host misses a run' : '错过运行时'}
            <select className="m-select" data-trigger-misfire="" value={missed} onChange={e => { resetTime(); policy(e.target.value as Missed); }}>
              <option value="skip">{en ? 'Skip after 1 minute' : '错过 1 分钟后跳过'}</option>
              <option value="runOnce">{en ? 'Run once on return' : '恢复后只补跑一次'}</option>
              <option value="catchUp">{en ? 'Run the latest missed tasks' : '限量补跑最近几次'}</option>
            </select></label>
          {missed === 'catchUp' && <label>{en ? 'Catch-up limit' : '最多补跑次数'}
            <Input required type="number" min={1} max={10} value={count} onChange={e => { resetTime(); cap(e.target.value); }} /></label>}
        </div>
      </>}
      {client.supports('trigger.decide') && <FlowSteps rows={steps} current={current} sources={choices} busy={busy}
        change={value => { command.current = ''; setSteps(value); }} />}
      <label>{en ? 'Precheck timeout in seconds' : '预检超时秒数'}
        <Input type="number" data-trigger-timeout="" min={0.1} max={60} step={0.001} value={seconds}
          onChange={e => timeout(e.target.value)} required /></label>
      {original?.hookPath && <p className="m-form__warning">{en ? 'Saving retires the previous webhook URL.' : '保存后原 Webhook 地址立即失效。'}</p>}
      {original?.enabled && <p className="m-form__warning">{en ? 'Saving cancels tasks that have not started. Existing runs continue.' :
        '保存会取消还没派发的任务，已经开始的对话继续运行。'}</p>}
      <div className="m-triggers__bar">
        <small>{en ? 'You can enable this task after saving.' : '保存后需单独确认启用。'}</small>
        <Button variant="primary" type="submit" data-trigger-save="" disabled={!!failed || !current || !project || !name.trim() ||
          !prompt.trim() || !stepsReady || (webhook && signed && !hasKey && !secret)}>{en ? 'Save as inactive' : '保存并保持停用'}</Button>
      </div>
    </fieldset>
  </form>;
}
