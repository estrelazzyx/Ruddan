import { RpcError, type ImActivityState, type ImDiagnostics, type ImPlatformCheck } from '@marina/contracts';
import { invalid, recordOf } from '../params.ts';
import { revision, type Bindings, type Rule } from './bindings.ts';
import { platformGateway } from './gateway.ts';
import type { ReceiverClient } from './relay/client.ts';
import { HISTORY_WINDOW } from './retention.ts';
import { CallbackSignals } from './signals.ts';

/** The optional public origin is only compared with the registration returned by a platform. */
function compareOrigin(value:unknown,rule:Rule,relay?:string) {
  if (value===undefined) return relay?.startsWith('https://')?relay:undefined;
  if (!relay && (rule.platform==='telegram' || rule.platform==='discord') && typeof value==='string' &&
      value.length<=300 && /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(value)) {
    try {
      const url=new URL(value);
      if (url.origin===value && url.port!=='0' && (rule.platform!=='telegram' || ['','80','88','8443'].includes(url.port))
        && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)) return value;
    } catch { /* Do not echo invalid input. */ }
  }
  return invalid('请只填写本机直连的公网 HTTPS 域名。');
}

type Flight={stop:AbortController;revision:string;origin?:string;done:Promise<ImPlatformCheck>};
const changed=()=>new RpcError('conflict','机器人配置已变化，请刷新后重新检查。');

export class BotDiagnostics {
  private readonly repo:Bindings;
  private readonly receiver:ReceiverClient;
  private readonly fetcher:typeof fetch;
  private readonly flights=new Map<string,Flight>();
  readonly signals=new CallbackSignals();
  private closed=false;

  constructor(repo:Bindings,receiver:ReceiverClient,request:typeof fetch) {
    this.repo=repo;
    this.receiver=receiver;
    this.fetcher=request;
  }

  forget(id:string) {
    this.flights.get(id)?.stop.abort();
    this.flights.delete(id);
    this.signals.clear(id);
  }

  close() {
    this.closed=true;
    for (const id of this.flights.keys()) this.forget(id);
  }

  async check(raw:unknown):Promise<ImDiagnostics> {
    if (this.closed) throw changed();
    const p=recordOf(raw);
    if ((p.mode!=='local' && p.mode!=='platform') || Object.keys(p).some(k=>
      !['id','expectedRevision','mode'].includes(k) && !(p.mode==='platform' && k==='origin'))) {
      invalid('请选择本机记录或平台自检。');
    }
    const rule=this.repo.current(revision(p));
    const saved=this.repo.bundle(rule);
    const detail=this.repo.diagnosticState(rule,!!saved?.relay);
    if (p.mode==='local') return this.report(rule,!!saved,detail);
    const origin=compareOrigin(p.origin,rule,saved?.relay?.url);
    if (!saved || !rule.enabled || this.repo.core.environment.id!==rule.environmentId) throw changed();
    const {id}=rule;
    let flight=this.flights.get(id);
    if (flight && (flight.revision!==rule.revision || flight.origin!==origin)) throw changed();
    if (!flight) {
      const stop=new AbortController();
      const done=platformGateway().checkPlatform(saved.config,{path:'/api/im/'+id,origin},{fetch:this.fetcher,signal:stop.signal});
      flight={stop,done,origin,revision:rule.revision};
      this.flights.set(id,flight);
    }
    try {
      const platform=await flight.done;
      if (this.closed || flight.stop.signal.aborted || !this.repo.live(id,rule.revision)
        || JSON.stringify(saved)!==JSON.stringify(this.repo.bundle(rule))) throw changed();
      return {...this.report(rule,true,this.repo.diagnosticState(rule,!!saved.relay)),platform};
    } finally {
      if (this.flights.get(id)===flight) this.flights.delete(id);
    }
  }

  private report(rule:Rule,credentialsReady:boolean,receiver:ImDiagnostics['receiver']):ImDiagnostics {
    const {id,revision}=rule;
    const checkedAt=this.repo.core.now();
    const since=checkedAt-HISTORY_WINDOW;
    const db=this.repo.db;
    // A different outgoing notification must never make a failed help response look successful.
    const help=db.prepare("SELECT i.at,i.state AS input,o.state AS reply FROM im_inputs i LEFT JOIN im_outputs o "+
      "ON o.dedupe='ack:'||i.id AND o.binding=i.binding AND o.revision=i.revision AND o.action='reply' "+
      "WHERE i.binding=? AND i.revision=? AND i.action='help' AND i.at>? ORDER BY i.at DESC,i.rowid DESC LIMIT 1")
      .get(id,revision,since);
    const sent=db.prepare('SELECT at,state FROM im_outputs WHERE binding=? AND revision=? AND at>? ORDER BY at DESC,rowid DESC LIMIT 1')
      .get(id,revision,since);
    const relay=receiver?this.receiver.diagnostic(rule):undefined;
    const local=this.signals.last(id,revision,checkedAt);
    const remote=relay?.signal;
    const incoming=remote && (!local || remote.at>local.at) ? remote : local;
    return {
      checkedAt,enabled:rule.enabled,credentialsReady,
      ...(receiver?{receiver,receiverSignals:relay?.supported}:{}),
      ...(incoming?{incoming}:{}),
      ...(help?{lastHelp:{at:Number(help.at),input:help.input as ImActivityState,
        ...(help.reply?{reply:help.reply as ImActivityState}:{})}}:{}),
      ...(sent?{latestDelivery:{at:Number(sent.at),state:sent.state as ImActivityState}}:{}),
    };
  }
}
