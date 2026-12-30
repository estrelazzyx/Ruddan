import { useEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { TriggerView } from '../../../lib/transport.ts';
import { driverName, effortName, modelName } from '../../threads/models/choice.ts';
import { toTransportError, useTransportCall } from '../../threads/shared/hooks.ts';
import { TriggerEditor } from './TriggerEditor.tsx';
import { ConfirmSteps } from './FlowSteps.tsx';
import { TriggerHistory } from './TriggerHistory.tsx';
import { instant, timing, version } from './labels.ts';
import './triggers.css';

function HookInstructions({ item, host }: { item: TriggerView; host: string }) {
  const en = useLocale() === 'en';
  const [feedback, setFeedback] = useState('');
  if (item.when.kind !== 'webhook' || !item.hookPath) return null;
  const url = host + item.hookPath;
  return <details className="m-triggers__address">
    <summary>{en ? 'Webhook URL and delivery' : '查看地址与接入方式'}</summary>
    <div className="m-triggers__bar">
      <code data-trigger-url="" tabIndex={0} dir="ltr">{url}</code>
      <Button type="button" size="sm" onClick={async () => {
        try { await navigator.clipboard.writeText(url); setFeedback(en ? 'Copied' : '已复制'); }
        catch { setFeedback(en ? 'Select and copy the address.' : '请选中地址手动复制。'); }
      }}>{en ? 'Copy' : '复制地址'}</Button>
    </div>
    {feedback && <small role="status">{feedback}</small>}
    <p>{en ? 'POST up to 64 KiB of UTF-8. Reuse X-Ruddan-Event-Id for retries. Duplicates are ignored for 10 minutes and while the original run is active or awaiting review.' :
      '用 POST 发送最多 64 KiB 的 UTF-8 正文。重试沿用 X-Ruddan-Event-Id。10 分钟内会去重，原任务未结束或待核实时也不会重复派发。'}</p>
    {item.when.signed ? <>
      <p>{en ? 'Set X-Ruddan-Timestamp to Unix milliseconds. Compute the lowercase HMAC-SHA256 hex of the timestamp, a period and the original body bytes. Send it as X-Ruddan-Signature.' :
        'X-Ruddan-Timestamp 填 Unix 毫秒时间。按顺序拼接时间戳、半角句点和原始正文，用密钥计算 HMAC-SHA256，把小写十六进制结果放在 X-Ruddan-Signature。'}</p>
      <p>{en ? 'Use this local address only as the destination. If forwarding, expose only this exact path over HTTPS.' :
        '这是本机接收地址。如需转发，仅通过 HTTPS 公开这一条完整路径。'}</p>
    </> : <p className="m-form__warning">{en ? 'Local only. Event ID is required. Do not forward this URL.' :
      '仅限本机，必须提供事件 ID。不要转发此地址。'}</p>}
  </details>;
}

type Action = { item: TriggerView; remove: boolean };

export default function TriggerSettings() {
  const client = useTransport();
  const en = useLocale() === 'en';
  const list = useTransportCall('trigger.list', {}, []);
  const { data, reload } = list;
  const [editor, edit] = useState<TriggerView | 'new' | null>(null);
  const [action, confirm] = useState<Action | null>(null);
  const [busy, working] = useState(false);
  const lock = useRef(false);
  const [error, fail] = useState('');
  const [message, status] = useState('');
  const note = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = client.subscribe(event => {
      if (event.type !== 'trigger.changed' || timer !== undefined) return;
      timer = setTimeout(() => { timer = undefined; reload(); }, 180);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [client, reload]);

  useEffect(() => {
    if (!action || !data || data.rules.some(t => t.id === action.item.id && t.revision === action.item.revision)) return;
    confirm(null);
    if (!lock.current) fail(en ? 'Task changed. Check the latest settings.' : '任务配置已更改，请重新核对。');
  }, [action, data, en]);

  useEffect(() => {
    if (error || message) note.current?.scrollIntoView({ block: 'nearest' });
  }, [error, message]);

  function clear() { fail(''); status(''); confirm(null); }

  async function run(work: () => Promise<unknown>, success: string) {
    if (lock.current) return false;
    lock.current = true;
    working(true);
    clear();
    try {
      await work();
      edit(null);
      status(success);
      reload();
      return true;
    } catch (e) {
      const issue = toTransportError(e);
      if (issue.code === 'outcome_unknown' || issue.code === 'offline') {
        fail(en ? 'No receipt. Check the refreshed list before retrying.' : '未收到回执，请先刷新列表核对，再决定是否重试。');
        reload();
      } else if (issue.code === 'conflict') {
        fail(en ? 'Configuration changed. Cancel and review the latest settings.' : '配置已变化，请取消后重新核对。');
        reload();
      } else fail(en ? 'Check the task, schedule, project, account and signing key.' : issue.message);
      return false;
    } finally { working(false); lock.current = false; }
  }

  function toggle(item: TriggerView) {
    void run(() => client.call('trigger.setEnabled', { ...version(item), enabled: !item.enabled }),
      item.enabled ? (en ? 'Paused. Existing chats continue.' : '已停用，已有对话继续运行。') : (en ? 'Task enabled.' : '任务已启用。'));
  }

  const feedback = <div ref={note} className="m-triggers__note">
    {error && <p className="m-error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
  </div>;

  return <div className="m-triggers">
    {list.error ? <div className="m-error" role="alert">{en ? 'Could not load tasks.' : '读取任务失败。'}
      <Button type="button" size="sm" onClick={reload}>{en ? 'Retry' : '重试'}</Button></div> :
      !data && <p role="status">{en ? 'Loading…' : '正在读取…'}</p>}
    {data && <>
      <div className="m-triggers__bar">
        <span className="m-triggers__host">{en ? 'Host' : '本机'} · {data.environmentName}</span>
        {!editor && <Button size="sm" variant="primary" data-add-trigger="" disabled={busy || !!list.error}
          onClick={() => { clear(); edit('new'); }}>{en ? 'New task' : '新建任务'}</Button>}
      </div>
      {editor ? <>
        <TriggerEditor original={editor === 'new' ? undefined : editor} busy={busy} info={data}
          save={input => void run(() => client.call('trigger.save', input), en ? 'Saved. Review and enable when ready.' : '已保存，核对后再启用。')}
          cancel={() => { clear(); edit(null); reload(); }} />
        {feedback}
      </> : <>
        {!data.rules.length && <p className="m-form__hint">{en ?
          'Start a supervised chat at a set time or when a webhook arrives. New tasks stay off until you enable them.' :
          '按时间或收到 Webhook 时，在指定项目发起监督模式对话。新任务默认停用。'}</p>}
        {feedback}
        {data.rules.map(item => {
          const target = item.providerInstanceId ? item.accountLabel ?? (en ? 'Account unavailable' : '账号不可用') :
            (en ? 'Program default' : '沿用程序登录');
          const keyMissing = item.when.kind === 'webhook' && item.when.signed && !item.keyReady;
          const missingStep = item.steps?.some((s, i) => s.kind === 'agent' && s.providerInstanceId && !item.stepAccounts?.[i]);
          const checking = action?.item.id === item.id && action.item.revision === item.revision;
          const remove = checking && action.remove;
          return <article className="m-triggers__item" key={item.revision} data-trigger-rule={item.id}>
            <div className="m-triggers__bar">
              <h3 dir="auto">{item.name}</h3>
              <span data-trigger-enabled={item.enabled}>{item.enabled ? (en ? 'Enabled' : '已启用') : (en ? 'Inactive' : '已停用')}</span>
            </div>
            <p>{timing(item.when, en)}</p>
            {item.nextAt !== null && <small>{en ? 'Next run' : '下次运行'} · {instant(item.nextAt, en,
              item.when.kind === 'cron' ? item.when.timeZone : undefined)}</small>}
            <small>{driverName(item.driverId, en)} · {target}{item.model ? ' · ' + modelName(item.model) : ''}
              {item.effort ? ' · ' + effortName(item.effort, en, item.driverId) : ''}
              {!!item.steps?.length && ' · ' + (1 + item.steps.length) + (en ? ' steps' : ' 步')}</small>
            {missingStep && <p role="alert">{en ? 'A later step needs a new account. Edit the task to select one.' :
              '后续步骤的账号不可用，请编辑任务并重新选择。'}</p>}
            <code dir="auto">{item.projectId}</code>
            {keyMissing && <p role="alert">{en ? 'Missing signing key. Edit the task to replace it.' : '签名密钥不可用，请编辑任务重新设置。'}</p>}
            <HookInstructions item={item} host={data.hostUrl} />
            {checking ? <div className="m-triggers__confirm">
              {remove ? <p>{en ? 'Remove this task and its local key? Existing chats will remain.' :
                '移除这项任务及对应的本机密钥？已有对话会保留。'}</p> : <>
                <p dir="auto" className="m-triggers__prompt">{item.prompt}</p>
                <ConfirmSteps item={item} en={en} />
                <p>{en ? 'Each run starts a supervised chat in this project root and uses this account’s quota. Requests need your approval.' :
                  '每次运行都会在此项目根目录发起监督模式对话，使用所选账号的额度。审批请求需要由你处理。'}</p>
                {item.when.kind === 'webhook' && !item.when.signed && <p className="m-form__warning">{en ?
                  'No signature check. Only use this URL locally.' : '没有签名校验，请仅在本机使用。'}</p>}
              </>}
              <div className="m-triggers__actions">
                <Button size="sm" data-trigger-confirm="" disabled={busy || !!list.error} variant={remove ? 'danger' : 'primary'}
                  onClick={() => remove ? void run(() => client.call('trigger.remove', version(item)), en ? 'Removed.' : '已移除。') : toggle(item)}>
                  {remove ? (en ? 'Confirm removal' : '确认移除') : (en ? 'Confirm enable' : '确认启用')}
                </Button>
                <Button size="sm" data-trigger-cancel="" disabled={busy} onClick={clear}>{en ? 'Cancel' : '取消'}</Button>
              </div>
            </div> : <div className="m-triggers__actions">
              <Button size="sm" data-trigger-switch="" disabled={busy || (!item.enabled &&
                (!!list.error || missingStep || keyMissing || (!!item.providerInstanceId && !item.accountLabel)))}
                onClick={() => { clear(); if (item.enabled) toggle(item); else confirm({ item, remove: false }); }}>
                {item.enabled ? (en ? 'Pause' : '停用') : (en ? 'Enable' : '启用')}</Button>
              <Button size="sm" variant="ghost" data-trigger-edit="" disabled={busy} onClick={() => { clear(); edit(item); }}>
                {en ? 'Edit' : '编辑'}</Button>
              <Button size="sm" variant="ghost" data-trigger-remove="" disabled={busy} onClick={() => { clear(); confirm({ item, remove: true }); }}>
                {en ? 'Remove' : '移除'}</Button>
            </div>}
          </article>;
        })}
        <TriggerHistory runs={data.runs} busy={busy || !!list.error}
          decide={input => run(() => client.call('trigger.decide', input), '')} />
      </>}
    </>}
  </div>;
}
