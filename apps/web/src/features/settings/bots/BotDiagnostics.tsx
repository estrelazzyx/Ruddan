import { useId, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useTransport } from '../../../app/transport.tsx';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import type { ImActivityState, ImBinding, ImDiagnostics, ImPlatformCheck } from '../../../lib/transport.ts';
import { messages } from './diagnostic-messages.ts';
import { publicOrigin, webhookPort } from './receiver-code.ts';

interface Props {bot:ImBinding;input:string;focusDomain:()=>void}
type Probe = {at:number;result:ImPlatformCheck;input:string};
type Code = keyof typeof messages.en;
type Row = {label:Code;code:Code;at?:number;warning?:boolean;extra?:Code[]};

function delivery(state:ImActivityState|undefined,help:boolean):Code {
  if (state==='sent') return help?'sent':'acceptedDelivery';
  if (state==='working' || state==='queued') return 'waiting';
  if (state==='cancelled' || state==='stale') return 'cancelled';
  if (state==='failed' || state==='uncertain') return state;
  return 'noReceipt';
}

function rows(bot:ImBinding,record:ImDiagnostics,platform?:ImPlatformCheck) {
  const result:Row[]=[];
  if (platform) {
    const {auth,registration,registrationError,warnings}=platform;
    const token=['feishu','dingtalk','wecom'].includes(bot.platform);
    result.push({label:'title',code:auth==='ok' && token?'granted':auth,warning:auth!=='ok',extra:warnings});
    if (auth==='ok') result.push({label:'endpoint',code:registrationError??registration,
      warning:!!registrationError || registration==='missing' || registration==='different'});
  }
  const incoming:Code=!record.credentialsReady?'credentials':!record.enabled?'paused':
    record.receiver && record.receiver!=='online'?'relayWait':
    record.incoming?.code??(record.receiverSignals===false?'relayOld':'noEvents');
  result.push({label:'incoming',code:incoming,at:record.incoming?.code===incoming?record.incoming.at:undefined,
    warning:!['accepted','challenge','held','forwarded','noEvents','duplicate'].includes(incoming)});
  const help=record.lastHelp;
  const reply=help?delivery(help.reply??help.input,true):'noHelp';
  result.push({label:'roundTrip',code:reply,at:help?.at,warning:['failed','uncertain','noReceipt'].includes(reply)});
  const recent=record.latestDelivery;
  if (recent && (!help || recent.state!==help.reply || recent.at>help.at+1000)) {
    const code=delivery(recent.state,false);
    result.push({label:'other',code,at:recent.at,warning:['failed','uncertain'].includes(code)});
  }
  return result;
}

export function BotDiagnostics({bot,input,focusDomain}:Props) {
  const client=useTransport();
  const locale=useLocale();
  const translate=useT();
  const t=(code:Code)=>translate(messages,code);
  const time=(at:number)=>new Date(at).toLocaleString(locale);
  const [open,show]=useState(false);
  const [check,setCheck]=useState<ImDiagnostics>();
  const [probe,setProbe]=useState<Probe>();
  const [busy,setBusy]=useState<'platform'|'local'>();
  const [error,fail]=useState(false);
  const [copied,feedback]=useState<'copied'|'copyFailed'>();
  const section=useId();
  const lock=useRef(false);
  if (client.kind!=='live' || client.session!==null || !client.supports('im.diagnose')) return null;
  const direct=!bot.relay && (bot.platform==='telegram' || bot.platform==='discord');
  const origin=direct?publicOrigin(input):undefined;
  const invalid=direct && !!input && (!origin || !webhookPort(bot,origin));
  const online=client.connectionState==='online';
  const platform=probe && probe.input===input?probe.result:undefined;
  const guide=['telegram','discord','slack'].includes(bot.platform)?'/ruddan help':'ruddan help';
  async function refresh(mode:'platform'|'local') {
    if (lock.current || !online) return;
    lock.current=true;
    setBusy(mode);
    fail(false);
    feedback(undefined);
    if (mode==='platform') setProbe(undefined);
    try {
      const edit={id:bot.id,expectedRevision:bot.revision};
      const result=await client.call('im.diagnose',mode==='local'?{...edit,mode}:{...edit,mode,...(origin?{origin}:{})});
      setCheck(result);
      if (result.platform) setProbe({at:result.checkedAt,result:result.platform,input});
      else if (!result.enabled || !result.credentialsReady) setProbe(undefined);
    } catch {
      fail(true);
      setCheck(undefined);
      setProbe(undefined);
    } finally {
      setBusy(undefined);
      lock.current=false;
    }
  }
  const report=check?rows(bot,check,platform):[];
  const summary=['Ruddan · '+bot.platform, ...report.map(row=>[t(row.label),t(row.code),
    ...(row.extra??[]).map(t),row.at && time(row.at)].filter(Boolean).join(' · '))].join('\n');
  const enabled=online && check?.enabled && check.credentialsReady;
  return <div className="m-bot-check" data-bot-diagnostics="">
    <Button size="sm" variant="ghost" data-bot-check="" aria-expanded={open} aria-controls={section}
      type="button" disabled={!online && !open} onClick={()=>{
        if (!open) {setProbe(undefined);setCheck(undefined);void refresh('local');}
        show(!open);
      }}>{t(open?'close':'open')}</Button>
    <div hidden={!open} id={section} className="m-bot-check__body">
      <p>{t('description')}</p>
      <div className="m-bots__buttons">
        <Button type="button" size="sm" data-diagnostic-probe="" disabled={!!busy || !enabled || invalid}
          onClick={()=>void refresh('platform')}>{t(busy==='platform'?'checking':'probe')}</Button>
        <Button type="button" size="sm" data-diagnostic-local="" disabled={!!busy || !online}
          onClick={()=>void refresh('local')}>{t(busy==='local'?'preparing':'local')}</Button>
      </div>
      {direct && (!input || invalid) && <small>{t(invalid?'originBad':'originHint')}{' '}
        <Button type="button" size="sm" variant="ghost" onClick={focusDomain} data-diagnostic-domain="">{t('testDomain')}</Button>
      </small>}
      {error && <p role="alert">{t('error')}</p>}
      {check && <>
        <div role="status" aria-live="polite" aria-busy={!!busy}>
          <dl>{report.map(row=><div key={row.label} data-diagnostic-row={row.label} data-result={row.code} data-warning={row.warning}>
            <dt>{t(row.label)}</dt>
            <dd>{t(row.code)}{row.at && <time>{time(row.at)}</time>}
              {row.extra?.map(code=><p key={code} className="m-bot-check__warning">{t(code)}</p>)}
              {row.label==='endpoint' && platform?.lastErrorAt &&
                <small>{translate(messages,'history',{time:time(platform.lastErrorAt)})}</small>}
            </dd>
          </div>)}</dl>
          {platform && probe && <small>{translate(messages,'checked',{time:time(probe.at)})}</small>}
          <small>{translate(messages,'updated',{time:time(check.checkedAt)})}</small>
        </div>
        {enabled && check.lastHelp?.reply!=='sent' && (!check.receiver || check.receiver==='online') &&
          <p data-diagnostic-guide="">{translate(messages,'guide',{command:guide})}</p>}
        {check.receiver==='online' && check.receiverSignals && <small>{t('relayDelay')}</small>}
        {check.lastHelp && <small>{t('helpTip')}</small>}
        {report.some(r=>r.code==='uncertain'||r.code==='failed') && <p>{t('retry')}</p>}
        <div className="m-bots__line">
          <Button size="sm" type="button" variant="ghost" data-diagnostic-copy="" disabled={!!busy} onClick={async()=>{
            try {await navigator.clipboard.writeText(summary);feedback('copied');}
            catch {feedback('copyFailed');}
          }}>{t('copy')}</Button>
          {copied && <small role="status">{t(copied)}</small>}
        </div>
        {copied==='copyFailed' && <pre tabIndex={0}>{summary}</pre>}
      </>}
    </div>
  </div>;
}
