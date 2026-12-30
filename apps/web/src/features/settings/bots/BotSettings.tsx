import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@marina/ui';
import { useTransport, useTransportStatus } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { useVisitState } from '../../../lib/useVisitState.ts';
import { projectName } from '../../inbox/aggregate.ts';
import { BotDiagnostics } from './BotDiagnostics.tsx';
import { BotActivity } from './BotActivity.tsx';
import { PublicCallback } from './PublicCallback.tsx';
import { QuickReceiver } from './QuickReceiver.tsx';
import { PendingTasks } from './PendingTasks.tsx';
import { ButtonHelp, ReceiverDetails, RouteStatus } from './RouteStatus.tsx';
import { approvalRoute, callback } from './route.ts';
import type { ImBinding, ImListing, ImMethods } from '../../../lib/transport.ts';
import { modelName, driverName, effortName } from '../../threads/models/choice.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { toTransportError, useTransportCall } from '../../threads/shared/hooks.ts';
import { BotEditor, fields, platforms, rev, type Save } from './BotEditor.tsx';
import './bots.css';

function Instructions({rule,info,seen,children}:{rule:ImBinding;info:ImListing;seen:boolean;children:ReactNode}) {
  // 首条命令到达时保持配置区挂载。用户可能仍在复制转发规则或对照平台设置。
  const [collapse]=useState(seen);
  const [origin,setOrigin]=useState('');
  const target=useRef<HTMLDivElement>(null);
  const focusDomain=()=>{
    const setup=target.current?.closest('details');
    if (setup) setup.open=true;
    target.current?.querySelector<HTMLInputElement>('[data-webhook-origin]')?.focus();
  };
  const en=useLocale()==='en';
  const [copy,feedback]=useState('');
  const url=callback(rule, info.hostUrl);
  const route=approvalRoute(rule, info);
  const command=['discord','slack','telegram'].includes(rule.platform)?'/ruddan':'ruddan';
  const privateTasks=rule.privacy || info.notificationPolicy==='off' || info.notificationPolicy==='private';
  const content=<div ref={target} className="m-bots__connect">
    <div className="m-bots__head">
      <b>{rule.relay ? (en?'Receiver callback':'收件机回调地址') : (en?'Local destination':'本机回调地址')}</b>
      <Button size="sm" type="button" disabled={!url} onClick={async ()=>{
        try { await navigator.clipboard.writeText(url); feedback(en?'Copied':'已复制'); }
        catch { feedback(en?'Select the address and copy it.':'请选中地址手动复制。'); }
      }}>{rule.relay?(en?'Copy':'复制地址'):(en?'Copy local URL':'复制本机地址')}</Button>
    </div>
    <code data-bot-url="" tabIndex={0}>{url}</code>
    {copy && <span role="status">{copy}</span>}
    <p>{en?'Project':'目标项目'} <code dir="auto" data-bot-directory="">{rule.projectId}</code></p>
    <ReceiverDetails bot={rule}/>
    {!rule.relay && <p>{en?'Use this loopback address only as the proxy target. Never expose the host or other routes.':
      '上面的本机地址只供代理转发。请勿公开主机首页或其他接口。'}</p>}
    <PublicCallback bot={rule} host={info.hostUrl} input={origin} set={setOrigin}/>
    <ol>
      <li>{en?'When ready, run a task with the configured agent.':'确认接通后，用绑定的智能体执行任务。'} <code dir="ltr">{command} run {en?'Review this project':'检查这个项目'}</code></li>
      {!privateTasks && <li>{en?'Check your recent tasks in the same chat with':'回到原会话查询自己最近的任务，用'} <code dir="ltr">{command} status</code>{en?'. Add a task number for one task. Results are visible to anyone in this chat.':'。加上任务号可单独查询。群内所有人都能看到回复。'}</li>}
    </ol>
    {rule.platform==='telegram' && <p data-bot-topic="telegram">{en
      ? 'For a task sent in a topic, return to that topic for updates. Other topics have separate task lists.'
      : '在话题里派活后，请回到原话题查看进度。不同话题的任务列表互相独立。'}</p>}
    {rule.platform==='slack' && <p data-bot-topic="slack">{en
      ? <>In a thread, mention the bot and type <code>ruddan run</code> followed by your task. Replies stay in that thread.</>
      : <>在讨论串里先提及机器人，再输入 <code>ruddan run</code> 和任务内容。后续回复会留在原讨论串。</>}</p>}
    {route==='card' && <ButtonHelp bot={rule}/>}
    <p>{route==='local' ? (en?'Approvals stay in Ruddan.':'当前只在 Ruddan 审批。')
      : (en?'Authorized users can approve once or reject in this chat. Requests expire in 24 hours.':'指定成员可在会话中允许本次操作或拒绝。审批入口在 24 小时后失效。')}</p>
  </div>;
  return <>
    <BotDiagnostics bot={rule} input={origin} focusDomain={focusDomain}/>
    {children}
    {collapse ? <details className="m-bots__extra" data-bot-setup="">
      <summary>{en?'Connection & commands':'接入地址与命令'}</summary>
      {content}
    </details> : content}
  </>;
}

function Routing({ en, receivers }: { en: boolean; receivers: boolean }) {
  return <details className="m-bots__extra m-bots__retention" data-bot-retention="">
    <summary>{en ? 'Connection and data retention' : '连接方式与记录保留'}</summary>
    <p>{en ? 'Your HTTPS endpoint forwards callbacks to this host. Replies go directly to the chat platform without a Ruddan cloud relay.' :
      '回调经你配置的 HTTPS 入口到达本机。本机直接向聊天平台发送回复，无需 Ruddan 云中转。'}</p>
    <p>{en ? <>With direct callbacks, use <code>ruddan status</code> to see tasks this host has received. An offline host cannot receive or reply. Check again after reconnecting. The browser’s “Send a task” queue is separate and allows manual reassignment.</> :
      <>直连时，本机收件后可用 <code>ruddan status</code> 查排队进度。主机离线时无法收件或回复，恢复后请先核对。浏览器的「跨环境派活」另有本地队列，可手动改派。</>}</p>
    {receivers && <p data-offline-help="">{en
      ? 'For offline tasks, save the bot and open Connection & activity. Pair a self-hosted receiver and sync it once. Review tasks here within 24 hours. If both machines are offline, new messages cannot be received. Offline approvals are not queued.'
      : '需要离线收件时，先保存机器人，在「接入与记录」连接自托管收件机。首次同步后，它可以暂存任务 24 小时，需回本页确认。两台机器都离线时无法收件，离线审批不排队。'}</p>}
    <p>{en ? 'For each bot, this host shows up to 40 recent entries. Cleanup removes settled entries older than 7 days. Queued and active work may remain longer.' :
      '每个机器人最多显示最近 40 条收发记录。收发结束且超过 7 天的记录在下次清理时删除。排队或处理中的任务可能保留更久。'}</p>
    <p>{en ? 'After 24 hours you cannot resend approval requests, questions or status reports. Removing a bot clears its local credentials and message history. Existing chats remain.' :
      '审批、提问通知和查询回执过 24 小时不能重发。移除机器人会清除本机凭据和收发记录，已有对话保留。'}</p>
    <p>{en ? 'The chat platform and any proxy you use manage their own logs.' : '聊天平台和自建代理的日志由各自管理。'}</p>
  </details>;
}

export default function BotSettings() {
  const client=useTransport();
  const online=useTransportStatus()==='online';
  const receivers=client.supports('im.inspectOffline') && client.supports('im.resolveOffline');
  const en=useLocale()==='en';
  const list=useTransportCall('im.list',{},[]);
  const [editor,edit]=useState<ImBinding|'new'|null>(null);
  const [selected,select]=useVisitState('selectedBot','','settings.bots');
  const [wizard,showWizard]=useState('');
  const [error,fail]=useState('');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  // 保存后 im.list 会异步刷新。期间旧地址不能被复制，待确认任务也不能被重复点开。
  const [removedRevision, removeRevision] = useState<string>();
  const [resolvedInput, markResolved] = useState<string>();
  // 普通收发事件会刷新列表，不应在手指抬起前禁用已核对的按钮。
  // 本窗口提交后，等列表移除这一项再允许处理下一项。主机仍按绑定版本和任务编号核准。
  const pendingBusy = busy || !!list.data?.offline?.some(item=>item.id===resolvedInput);
  const info = list.data && {
    ...list.data,
    bindings: list.data.bindings.filter(b=>b.revision!==removedRevision),
    offline: list.data.offline?.filter(row=>row.id!==resolvedInput),
  };
  // 默认程序无需额外读取。只用与配置选择器相同的名称摘要，不能拿同一驱动的其他账号代替缺失项。
  const accountIds=info?.bindings.map(b=>b.providerInstanceId).filter(Boolean).sort().join(',') ?? '';
  const accounts=useTransportCall('provider.instances',{},[accountIds],
    !editor && !!accountIds && client.supports('provider.instances'));
  const refresh=list.reload;
  useEffect(()=>{
    if (editor) return;
    let timer: ReturnType<typeof setTimeout>|undefined;
    const unsubscribe=client.subscribe(event=>{
      if(event.type!=='im.changed' || timer!==undefined) return;
      timer=setTimeout(()=>{ timer=undefined; refresh(); },220);
    });
    return ()=>{unsubscribe();clearTimeout(timer);};
  },[client,editor,refresh]);
  const clear=()=>{fail('');setMessage('');};
  async function run(fn:()=>Promise<void>, retryConflict?: string) {
    if (lock.current) return;
    lock.current=true;
    setBusy(true);
    clear();
    try { await fn(); list.reload(); }
    catch (err) {
      const error=toTransportError(err);
      if (error.code==='outcome_unknown' || error.code==='offline') {
        fail(en?'Result unknown. Reload the list before trying again.':'未收到回执，请先重新读取并核对后再操作。');
      } else if (error.code==='conflict') {
        if (retryConflict) list.reload();
        fail(retryConflict ?? (en?'Settings changed. Cancel and refresh the list.':'配置已变更，请取消后刷新列表。'));
      } else fail(en?'Check credentials, project and user IDs on this host.':error.message);
    } finally { lock.current=false;setBusy(false); }
  }
  const resolve=(params:ImMethods['im.resolveOffline']['params'])=>void run(async()=>{
    await client.call('im.resolveOffline',params);
    markResolved(params.inputId);
    setMessage(params.decision==='start' ? (en?'Task queued on this host.':'任务已在本机排队。') : (en?'Task discarded.':'已丢弃任务。'));
  },en?'This task could not be processed. Check for changes to the task, project or capacity.':'任务、项目或并发状态已变化，请重新核对。');
  const save=(input:Save,pair=false)=>void run(async()=>{
    const {binding}=await client.call('im.save',input);
    showWizard(pair?binding.revision:'');
    removeRevision(input.edit?.expectedRevision);
    edit(null);select(binding.id);
    setMessage(binding.enabled?(en?'Bot saved.':'机器人已保存。'):(en?'Paused.':'已暂停接收。'));
  });
  const waiting=(b:ImBinding)=>info?.offline?.some(item=>item.bindingId===b.id);
  const loss=en?'Pending offline tasks will be cleared. ':'尚未处理的离线任务将被清除。';
  function toggle(b:ImBinding) {
    if (b.enabled && (b.activeJobs || b.relay) && !window.confirm((b.relay?loss:'')+(en?'Running tasks stay in Ruddan and will stop sending messages. Pause?':'已有任务继续在 Ruddan 运行，停止向会话同步。确认暂停？'))) return;
    save({binding:{...fields(b),enabled:!b.enabled},commandId:newClientId(),edit:rev(b)});
  }
  const remove=(b:ImBinding)=>{
    if (!window.confirm((b.relay?loss:'')+(en?'Remove '+b.name+' and its local credentials? Existing chats will remain.':'移除「'+b.name+'」及本机凭据？已有对话会保留。'))) return;
    void run(async()=>{await client.call('im.remove',rev(b));removeRevision(b.revision);select('');setMessage(en?'Bot removed.':'已移除机器人。');});
  };
  return <div className="m-bots">
    {info && !editor && <div className="m-bots__head">
      <p className="m-form__hint">{en?'Assign tasks from chat to this host.':'通过聊天平台给这台主机派活，处理审批。'}</p>
      <div className="m-bots__buttons">
        {info.bindings.length>0 && <Button type="button" data-bot-reload="" variant="ghost" size="sm" disabled={busy||list.loading}
          onClick={()=>{clear();list.reload();if (accountIds) accounts.reload();}}>{en?'Refresh':'刷新状态'}</Button>}
        <Button type="button" size="sm" data-add-bot="" variant="primary" disabled={busy} onClick={()=>{clear();edit('new');}}>{en?'Add bot':'添加机器人'}</Button>
      </div>
    </div>}
    {list.loading && <span role="status">{en?'Loading…':'正在读取…'}</span>}
    {info && editor && <BotEditor info={info} receivers={receivers} original={editor==='new'?undefined:editor} busy={busy}
      guided={client.supports('im.setupReceiver')} save={(value,pair)=>{
        if (editor!=='new' && waiting(editor) && !window.confirm(loss+(en?'Save changes?':'仍然保存？'))) return;
        save(value,pair);
      }} cancel={()=>{edit(null);clear();list.reload();}} />}
    {message && <div role="status" className="m-form__hint">{message}</div>}
    {(error || list.error) && <div role="alert" className="m-error">{error || (en?'Bot settings unavailable.':'未能读取聊天机器人配置。')}</div>}
    {info && !editor && <>
      {info.notificationPolicy && info.notificationPolicy!=='available' &&
        <p className="m-form__hint" data-bot-policy={info.notificationPolicy}>
          {info.notificationPolicy==='off'
            ? (en?'Host notifications are off. Check progress and approve in Ruddan.':'主机通知已关闭，任务进度和审批请在 Ruddan 查看。')
            : info.notificationPolicy==='private'
              ? (en?'Host privacy hides task numbers, progress and approval buttons in chat.':'主机已开启隐私模式，群聊不会显示任务号、进度和审批按钮。')
              : (en?'Approval notices are off. Approve requests in Ruddan.':'审批通知已关闭，请在 Ruddan 内处理审批。')}{' '}
          <Link to="/settings/notifications">{en?'Notification settings':'通知设置'}</Link>
        </p>}
      {receivers && online && !list.error && !!info.offline?.length &&
        <PendingTasks info={info} busy={pendingBusy} resolve={resolve}/>}
      <Routing en={en} receivers={receivers} />
      {!info.bindings.length && !list.refreshing && <p className="m-bots__empty">{info.platforms.map(p=>platforms(en)[p.id]).join(' · ')}</p>}
      {info.bindings.map(b=>{
        const open=selected===b.id;
        const account=b.providerInstanceId
          ? accounts.data?.instances.find(a=>a.id===b.providerInstanceId && a.driverId===b.driverId)?.label
            ?? (accounts.loading ? (en?'Loading…':'正在读取…') : (en?'Check selected account':'请核对所选账号'))
          : (en?'Program login':'程序登录');
        const events=info.recent.filter(item=>item.bindingId===b.id);
        const jobs=info.tasks?.filter(item=>item.bindingId===b.id)??[];
        const seen=!!(events.length || jobs.length);
        return <article key={b.id} className="m-bots__entry" data-bot-id={b.id} data-bot-enabled={b.enabled}>
          <div className="m-bots__head"><strong>{b.name}</strong>
            <span className="m-bots__state" data-live={b.enabled && b.credentialsReady}>{!b.credentialsReady?(en?'Check credentials':'请核对凭据'):
              !b.enabled?(en?'Paused':'已暂停'):b.lastReceivedAt?(en?'Received commands':'已收到命令'):(en?'Waiting for commands':'等待首条命令')}</span>
          </div>
          <p>{platforms(en)[b.platform]} · {driverName(b.driverId,en)} · <bdi data-bot-account="">{account}</bdi> · {b.model?modelName(b.model):(en?'Default model':'默认模型')}
            {b.effort?' · '+effortName(b.effort,en,b.driverId):''}</p>
          <RouteStatus bot={b} listing={info}/>
          <p className="m-bots__project" title={b.projectId}><bdi>{projectName(b.projectId)}</bdi>
            {b.privacy && <span> · {en?'Private notices':'仅通用提醒'}</span>}
            {b.activeJobs>0 && <span> · {en?b.activeJobs+' active':b.activeJobs+' 进行中'}</span>}
          </p>
          <div className="m-bots__buttons">
            <Button type="button" size="sm" aria-expanded={open} data-bot-details="" onClick={()=>{showWizard('');select(open?'':b.id);}}>
              {open?(en?'Collapse':'收起'):(en?'Connection & activity':'接入与记录')}</Button>
            <Button type="button" size="sm" data-bot-edit="" disabled={busy} onClick={()=>{clear();edit(b);}}>{en?'Edit':'编辑'}</Button>
            <Button type="button" size="sm" data-bot-toggle="" disabled={busy} onClick={()=>toggle(b)}>{b.enabled?(en?'Pause':'暂停'):(en?'Enable':'启用')}</Button>
          </div>
          {open && <>
            <Instructions key={b.revision} rule={b} info={info} seen={seen}>
            {online && !list.error && b.enabled && b.credentialsReady && client.supports('im.setupReceiver') &&
              <QuickReceiver key={'receiver:'+b.revision} bot={b} open={wizard===b.revision}
                setOpen={value=>showWizard(value?b.revision:'')} busy={busy} run={action=>void run(async()=>{
                if (await action()==='saved') {
                  showWizard('');
                  removeRevision(b.revision);
                  setMessage(en?'Switched. Wait for “Receiver connected” before updating the callback in the platform console.':
                    '已切换。等状态显示「收件机已连接」后，把平台回调改为接入说明中的地址。');
                }
              },en?'Settings changed. Check the refreshed bot before continuing.':'设置已变化，请核对更新后的机器人。')}/>}
            <BotActivity rule={b} jobs={jobs} events={events} busy={busy} onRetry={item=>{
              if (window.confirm(en?'Resend only this notification? The chat may already have received it.':'仅重发通知，不重新执行任务。原消息可能已送达，确认重发？')) {
                void run(async()=>{
                  await client.call('im.retry',{...rev(b),deliveryId:item.id});
                  setMessage(en?'Notification queued.':'通知已重新排队。');
                }, en?'This entry expired or changed. Nothing was resent.':'记录已过期或状态已变化，未重发。');
              }
            }}/>
            </Instructions>
            <div><Button type="button" size="sm" data-bot-remove="" variant="ghost" disabled={busy} onClick={()=>remove(b)}>{en?'Remove bot':'移除机器人'}</Button></div>
          </>}
        </article>;
      })}
    </>}
  </div>;
}
