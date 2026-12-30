import { useLayoutEffect, useRef, useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale } from '../../../lib/i18n/index.ts';
import type { ImBinding, ImMethods, ReceiverCheck } from '../../../lib/transport.ts';
import { newClientId } from '../../threads/shared/format.ts';
import { receiverCode, receiverProxy, receiverToken, webhookPort } from './receiver-code.ts';
import { relayOrigin } from './route.ts';

type Setup=ImMethods['im.setupReceiver'];
type Props={
  bot:ImBinding;
  busy:boolean;
  open:boolean;
  setOpen:(value:boolean)=>void;
  run:(operation:()=>Promise<ReceiverCheck>)=>void;
};

const issues:Record<Exclude<ReceiverCheck,'ready'|'saved'>,[string,string]>={
  identity:['请核对接入码、收件机版本和转发的 Authorization 请求头。','Check the setup code, receiver version and forwarded Authorization header.'],
  credentials:['两端的平台资料不同。请在收件机按 Ctrl+C，重新打开向导核对各项。','Platform fields differ. Stop the receiver with Ctrl+C, reopen the wizard and enter matching values.'],
  clock:['两台机器的时钟相差超过 30 秒。请先校时再检查。','Clocks differ by over 30 seconds. Sync both clocks and try again.'],
  callback:['取件已连通，平台回调未通过。请核对 /api/im/ 路径的 POST 转发。','Polling works. Check POST forwarding for the /api/im/ callback.'],
  callbackGet:['企业微信还需要 GET 回调。请检查同一路径的 GET 转发。','WeCom also requires GET forwarding on the callback path.'],
  route:['地址有响应，但无法核实收件机。请检查转发路径和收件机版本。','The endpoint responded but could not be verified. Check both routes and the receiver version.'],
  unreachable:['无法连接。请检查收件机进程、HTTPS 地址和证书。','Cannot connect. Check the receiver process, HTTPS address and certificate.'],
  timeout:['5 秒内未收到回执。请检查网络和转发设置。','No response in 5 seconds. Check the network and proxy.'],
  useNewCode:['请给新机使用不同的地址和新接入码。原连接未更改。','Use a different address and a new code for the new receiver. The current connection is unchanged.'],
  syncing:['原收件机还在同步。请核对任务，等同步完成后再检查。','The current receiver is still syncing. Review any tasks and check again when it finishes.'],
  sourceUnavailable:['无法核对原收件机。请先恢复原机连接，或在下方确认手动恢复。','Cannot verify the old receiver. Reconnect it or confirm manual recovery below.'],
  busy:['还有任务或消息待处理。请等任务结束、核对收发记录后再试。','Finish active tasks and review pending messages before switching.'],
};

function ProxyInfo({bot,origin,en}:{bot:ImBinding;origin?:string;en:boolean}) {
  const [result,set]=useState<'copied'|'manual'>();
  const sample=receiverProxy(bot,origin??'');
  return <details className="m-bots__extra">
    <summary>{en?'Set up HTTPS forwarding':'配置 HTTPS 转发'}</summary>
    <p>{en?'Forward only these exact paths to the receiver on 127.0.0.1:47910. Preserve headers, query and body. Allow long polling for at least 25 seconds.':
      '仅把这两个完整路径转发到收件机的 127.0.0.1:47910。保留请求头、查询和原文，长轮询超时至少 25 秒。'}</p>
    <code dir="ltr">{bot.platform==='wecom'?'GET / POST':'POST'} {bot.callbackPath}</code>
    <code dir="ltr">POST /api/im-receiver/{bot.id}</code>
    {sample ? <>
      <p>{en?'Caddy example for a dedicated domain. Merge with existing routes if sharing a domain.':
        '以下 Caddy 示例适用于独立域名。已有其他机器人时，请合并路径，保留原规则。'}</p>
      <pre dir="ltr" data-receiver-proxy="">{sample}</pre>
      <Button type="button" data-copy-proxy="" size="sm" onClick={async()=>{
        try {await navigator.clipboard.writeText(sample);set('copied');}catch {set('manual');}
      }}>{en?'Copy Caddyfile':'复制 Caddy 配置'}</Button>
      {result && <small role="status">{result==='copied'?(en?'Copied':'已复制'):(en?'Select the text to copy it.':'请选择上面的配置手动复制。')}</small>}
    </> : <p>{en?'Enter an HTTPS domain for a Caddy example.':'填写 HTTPS 域名后可复制 Caddy 配置。'}</p>}
  </details>;
}

export function QuickReceiver({bot,busy,run,open,setOpen}:Props) {
  const en=useLocale()==='en';
  const client=useTransport();
  const heading=useRef<HTMLElement>(null);
  const ready=useRef<HTMLDivElement>(null);
  const [code,setCode]=useState('');
  const [shown,reveal]=useState(false);
  const [reuse,restore]=useState(false);
  const [copied,mark]=useState(false);
  const [address,setAddress]=useState('');
  const [result,setResult]=useState<ReceiverCheck>();
  const [checking,setChecking]=useState(false);
  const origin=relayOrigin(address);
  const token=receiverToken(bot,code);
  const moving=!!bot.relay && open;
  const saved=!!bot.relay && !open;
  const [sourceDisabled,acknowledge]=useState(false);
  const recover=moving && result==='sourceUnavailable';
  const verified=result==='ready' || recover;
  const changeTarget=()=>{setResult(undefined);acknowledge(false);};
  const moveTitle=en?'Change receiver':'更换收件机';
  useLayoutEffect(()=>{
    if (!open || saved) return;
    heading.current?.focus({preventScroll:true});
    heading.current?.scrollIntoView({block:'start'});
  },[open,saved]);
  useLayoutEffect(()=>{
    if (!verified || !open || saved) return;
    ready.current?.focus({preventScroll:true});
    ready.current?.scrollIntoView({block:'center'});
  },[verified,open,saved]);
  const issue=saved && result==='credentials' ? (en?'The saved platform fields differ. Check both configurations.':'两端的平台资料不同，请核对原收件机配置。') :
    result && result!=='ready' && result!=='saved' ? issues[result][en?1:0] : undefined;
  const clear=()=>{setCode('');changeTarget();reveal(false);mark(false);};
  const copyCode=async()=>{
    const current=code||receiverCode(bot);
    setCode(current);
    try {await navigator.clipboard.writeText(current);mark(true);reveal(false);}
    catch {mark(false);reveal(true);}
  };
  const submit=(confirm=false)=>{
    const edit={id:bot.id,expectedRevision:bot.revision};
    const relay=origin && token?{url:origin,token}:undefined;
    if (busy || checking || (!saved && !relay) || (confirm && (!verified || !relay || saved))) return;
    if (confirm && recover && !sourceDisabled) return;
    const args:Setup['params']=moving
      ? confirm ? {...edit,action:'move',relay:relay!,commandId:newClientId(),sourceDisabled:recover && sourceDisabled}
        : {...edit,action:'checkMove',relay:relay!}
      : confirm ? {...edit,action:'connect',relay:relay!,commandId:newClientId()}
        : {...edit,action:'check',relay};
    run(async()=>{
      setChecking(true);changeTarget();
      try {
        const next=await client.call('im.setupReceiver',args);
        if (next.status==='saved') clear();
        else setResult(next.status);
        return next.status;
      } finally {setChecking(false);}
    });
  };
  const button=<Button type="button" size="sm" data-receiver-check="" disabled={busy||checking||(!saved && (!origin||!token))}
    onClick={()=>submit()}>{checking?(en?'Checking…':'正在核对…'):saved?(en?'Check receiver':'检查收件机连接'):moving?(en?'Check new receiver':'检查新收件机'):(en?'Check connection':'检查连接')}</Button>;
  const error=issue && <p role="alert" className="m-form__warning" data-receiver-issue={result}>{issue}</p>;
  if (saved) return <div className="m-bots__buttons">
    {button}
    {bot.canMoveReceiver && <Button type="button" size="sm" variant="ghost" data-receiver-move="" disabled={busy||checking}
      onClick={()=>{clear();setOpen(true);}}>{moveTitle}</Button>}
    {verified && <span role="status" data-receiver-ready="">{en?'Receiver and credentials match.':'收件机和平台资料匹配。'}</span>}
    {error}
  </div>;
  if (!open) return <div className="m-bots__buttons">
    <Button type="button" size="sm" data-receiver-open="" disabled={busy} onClick={()=>setOpen(true)}>
      {en?'Connect an offline receiver':'接入离线收件机'}
    </Button>
    <span className="m-form__hint">{en?'Hold tasks for up to 24 hours.':'本机关机后，暂存派活最多 24 小时。'}</span>
  </div>;

  return <section className="m-bots__connect m-bots__quick" data-receiver-quick="">
    <div className="m-bots__head">
      <strong ref={heading} tabIndex={-1}>{moving?moveTitle:en?'Connect an offline receiver':'接入离线收件机'}</strong>
      <Button type="button" size="sm" variant="ghost" data-receiver-close="" disabled={busy}
        onClick={()=>{clear();setOpen(false);restore(false);setAddress('');}}>{en?'Cancel':'取消'}</Button>
    </div>
    {moving ? <>
      <p>{en?'Current receiver':'原收件机'}</p>
      <code dir="ltr" data-receiver-source="">{bot.relay?.url}</code>
      <p>{en?'Set up a different receiver with a new code. Checking it does not change this connection.':
        '请在另一台收件机上使用新接入码。检查期间仍使用原连接。'}</p>
    </> : <p>{en?'Use an always-on computer you trust. Direct callbacks stay active until you confirm.':
      '请使用自己管理的常在线设备。确认切换前，本机继续直接收件。'}</p>}
    <b>{en?'1. Start the receiver':'1. 启动收件机'}</b>
    <p>{en?'Open the launcher in the receiver package or run this command from its folder.':
      '在收件机上打开解压包内的启动文件，或在该目录运行下面的命令。'}</p>
    <code dir="ltr">node ruddan-receiver.mjs</code>
    <b>{en?'2. Pair this bot':'2. 连接这个机器人'}</b>
    <p>{en?'Paste the code into the receiver and enter the same platform credentials there. Keep the code private. It contains a lasting connection token, not your platform keys.':
      '把接入码粘贴到收件机，再按提示填写相同的平台资料。接入码含长期连接令牌，不含平台密钥，请勿发到聊天中。'}</p>
    {reuse ? <label>{en?'Previously copied code':'之前复制的接入码'}
      <Input type="password" data-receiver-import="" autoComplete="new-password" dir="ltr" spellCheck={false} value={code} disabled={busy}
        aria-invalid={!!code && !token} onChange={e=>{setCode(e.target.value.trim());changeTarget();}}/>
      {!!code && !token && <small role="alert">{en?'This code does not match this bot.':'接入码与当前机器人不匹配。'}</small>}
    </label> : <>
      <div className="m-bots__buttons">
        <Button type="button" data-receiver-copy="" size="sm" disabled={busy} onClick={copyCode}>
          {copied?(en?'Copy again':'再次复制'):(en?'Copy setup code':'复制接入码')}
        </Button>
        <Button type="button" data-receiver-show="" variant="ghost" size="sm" disabled={busy}
          onClick={()=>{if(!code)setCode(receiverCode(bot));reveal(!shown);}}>
          {shown?(en?'Hide':'隐藏接入码'):(en?'Show code':'显示接入码')}</Button>
        {copied && <span role="status" data-receiver-copied="">{en?'Copied':'已复制'}</span>}
      </div>
      {shown && <code data-receiver-code="" tabIndex={0} dir="ltr">{code}</code>}
    </>}
    <Button type="button" size="sm" data-receiver-existing="" disabled={busy} variant="ghost"
      onClick={()=>{clear();restore(!reuse);}}>{reuse?(en?'Use a new code':'改用新接入码'):(en?'Already copied a code?':'已有接入码')}</Button>
    <b>{en?'3. Verify and switch':'3. 核对并切换'}</b>
    <label>{en?'Receiver address':'收件机地址'}
      <Input data-receiver-address="" dir="ltr" spellCheck={false} autoComplete="off" placeholder="https://inbox.example.com"
        value={address} aria-invalid={!!address && !origin} disabled={busy}
        onChange={e=>{setAddress(e.target.value.trim());changeTarget();}}/>
    </label>
    {!!address && !origin && <small role="alert">{en?'Enter only the HTTPS origin. Omit the callback path.':'仅填写 HTTPS 源地址，去掉回调路径、账号和查询参数。'}</small>}
    {origin?.startsWith('https://') && !webhookPort(bot,origin) && <small className="m-form__warning" data-receiver-port="">
      {en?'For Telegram use HTTPS on port 443, 80, 88 or 8443. A connection check alone does not test Telegram delivery.':
        'Telegram 的 HTTPS 回调只支持 443、80、88 和 8443 端口。收件机连接检查不能验证 Telegram 送达。'}</small>}
    <ProxyInfo bot={bot} origin={origin} en={en} key={origin}/>
    {origin?.startsWith('http://127.0.0.1') && <small className="m-form__warning" data-receiver-local="">
      {en?'Local testing only. This address cannot receive public callbacks.':'此地址仅供本机测试，聊天平台无法从公网访问。'}</small>}
    {!recover && error}
    {verified && <div ref={ready} tabIndex={-1} className="m-bots__options" data-receiver-ready="" role="status">
      <b>{moving?(en?'New receiver verified':'新收件机已核对'):en?'Both routes and platform credentials match.':'取件、回调路径和平台资料核对通过。'}</b>
      {moving && <><code dir="ltr" data-receiver-previous="">{bot.relay?.url}</code>
        <span>{en?'Move to':'切换到'}</span></>}
      <code dir="ltr">{origin}{bot.callbackPath}</code>
      {moving ? <p>{en?'Pause callbacks to the old address and finish reviewing its tasks first. Old messages and alternative bot settings will not be transferred.':
        '请先在平台暂停旧回调，核对原机任务。旧队列和备选设置不会迁移。'}</p> :
        <p>{en?'Switching stops direct callbacks. Offline tasks require review. Approvals are never queued.':
          '确认后本机将停止直接收件。离线派活需逐条确认，审批不会排队。'}</p>}
      {recover && <>
        {error}
        <label className="m-bots__check">
          <input type="checkbox" data-receiver-source-disabled="" checked={sourceDisabled} disabled={busy}
            onChange={e=>acknowledge(e.target.checked)}/>
          {en?'I disabled the old callback on the platform. Unsynced messages on the old receiver will not move.':
            '我已在平台停用旧回调，知道原机未同步的消息不会转移。'}
        </label>
      </>}
    </div>}
    <div className="m-bots__buttons">
      {button}
      {verified && <Button data-receiver-connect="" type="button" variant="primary" size="sm" disabled={busy||checking||(recover&&!sourceDisabled)}
        onClick={()=>submit(true)}>{moving?(en?'Confirm change':'确认换机'):en?'Confirm switch':'确认切换'}</Button>}
    </div>
  </section>;
}
