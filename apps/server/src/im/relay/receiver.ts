import { setTimeout as delay } from 'node:timers/promises';
import { normalizeCommandText, parseApprovalValue, parseCommand, receivePlatform, type CallbackRequest, type PlatformReply } from '@marina/im-gateway';
import { matchesToken, routesOf, sharesMemberScope, type ReceiverRoute } from './config.ts';
import { DAY, commandOf, copyRequest, installation, uuid, validPolicy, validRun, type Delivery, type Policy, type Pull } from './protocol.ts';
import { feedback, Replies, type Feedback } from './feedback.ts';
import { Journal } from './journal.ts';
import { CallbackSignals } from '../signals.ts';
import type { ImSignalCode } from '@marina/contracts';
import { answerCheck, type ProbeTarget } from './probe.ts';

const empty = (status:number):PlatformReply=>({status,contentType:'text/plain; charset=utf-8',body:''});
interface Recipient { userId:string; chatId:string; topicId?:string; approval:boolean; card:boolean }
interface Poll { deliver:(item:Delivery|null)=>void; revision:string; nonce:string }

export interface ReceiverOptions {
  database:string;
  bindings:ReceiverRoute[];
  fetch:typeof fetch;
  now?:()=>number;
  waitMs?:number;
  /** 仅独立启动向导使用。首次授权前将新配置独占写入私有目录。 */
  beforeRegister?:(id:string)=>void;
}

/** 常开自托管设备。接收与授权不依赖执行主机在线，所有启动及审批仍由主机负责。 */
export class BotReceiver {
  private readonly journal:Journal;
  private readonly signals=new CallbackSignals();

  latestSignal(id:string,revision:string) {
    return this.signals.last(id,revision,this.now())??null;
  }
  private readonly routes:Map<string,ReceiverRoute>;
  private readonly replies:Replies;
  private readonly now:()=>number;
  private readonly waitMs:number;
  private readonly beforeRegister?:ReceiverOptions['beforeRegister'];
  private readonly polls=new Map<string,Poll>();
  private readonly departed=new Map<string,string>();
  // 每个绑定只保留最近一次隐私标记。在途回执一旦受限，关闭隐私也不补发旧详情。
  private readonly privacyMarks=new Map<string,symbol>();
  private readonly recent=new Map<string,number>();
  private readonly notices=new Map<string,NodeJS.Timeout>();
  private readonly cleanup:NodeJS.Timeout;
  private closed=false;

  constructor(options:ReceiverOptions) {
    this.routes=routesOf(options.bindings);
    this.replies=new Replies(options.fetch);
    this.now=options.now??Date.now;
    this.waitMs=options.waitMs??15_000;
    this.beforeRegister=options.beforeRegister;
    this.journal=new Journal(options.database,[...this.routes.values()]);
    this.journal.prune(this.now());
    this.cleanup=setInterval(()=>{
      try { this.journal.prune(this.now()); }
      catch { console.error('[ruddan] 收件机记录清理失败，请核对本机存储。'); }
    },30_000).unref();
  }

  authenticated(id:string,header:string|undefined) {
    const route=this.routes.get(id);
    return !!route && matchesToken(route,header);
  }

  check(id:string,header:string,target:ProbeTarget='poll') {
    if (!this.closed) return answerCheck(this.routes.get(id),header,this.now(),target);
  }

  private available(id:string) { return this.polls.has(id); }

  /** 确认只清理对应已发包。服务器没等到回执的派活一律交给人核实。 */
  pull(id:string,input:Pull,signal:AbortSignal):Promise<Delivery|null> {
    const route=this.routes.get(id);
    if (this.closed || signal.aborted || !route || !input || !uuid(input.nonce) || !validPolicy(input.policy,route.credentials.platform)
      || input.installation!==installation(route.token,route.credentials,input.nonce)
      || (input.ack!==undefined && !/^Q-[A-F0-9]{16}$/.test(input.ack))) throw new Error('Invalid receiver request');
    if (this.departed.get(id)===input.nonce) return Promise.resolve(null);
    const now=this.now();
    const policy=input.policy;
    this.beforeRegister?.(id);
    this.journal.register(id,policy,now);
    if (policy.private) this.privacyMarks.set(id,Symbol());
    this.recent.set(id,now);
    this.polls.get(id)?.deliver(null);
    if (input.ack) {
      this.journal.ack(id,input.ack);
      const key=id+input.ack;
      clearTimeout(this.notices.get(key));
      this.notices.delete(key);
    }
    const next=this.journal.next(id,now);
    if (next || input.hello) return Promise.resolve(next??null);
    return new Promise(resolve=>{
      const finish=(item:Delivery|null)=>{
        clearTimeout(timeout);
        signal.removeEventListener('abort',abort);
        if (this.polls.get(id)?.deliver===finish) this.polls.delete(id);
        resolve(item);
      };
      const abort=()=>finish(null);
      const timeout=setTimeout(abort,this.waitMs).unref();
      signal.addEventListener('abort',abort,{once:true});
      this.polls.set(id,{deliver:finish,revision:policy.revision,nonce:input.nonce});
    });
  }

  disconnect(id:string,nonce:string) {
    if (this.closed || !this.routes.has(id) || !uuid(nonce)) return;
    const active=this.polls.get(id);
    if (active && active.nonce!==nonce) return;
    this.departed.set(id,nonce);
    this.recent.delete(id);
    active?.deliver(null);
  }

  pause(id:string,revision:string) {
    if (this.closed || !this.routes.has(id) || !uuid(revision) || !this.journal.forget(id,revision,this.now())) return;
    this.polls.get(id)?.deliver(null);
    this.recent.delete(id);
  }

  private alternatives(route:ReceiverRoute,to:Recipient) {
    const now=this.now();
    return (route.alternatives??[]).flatMap(option=>{
      const last=this.recent.get(option.id);
      if (!this.available(option.id) && (last===undefined || now-last>=20_000)) return [];
      const target=this.journal.owner(option.id)?.policy;
      const alternative=this.routes.get(option.id);
      if (!target || target.private || !alternative || !sharesMemberScope(route.credentials,alternative.credentials) ||
          !target.senderIds.includes(to.userId) || !target.chatIds.includes(to.chatId)) return [];
      return [{...option,revision:target.revision,privacy:this.privacyMarks.get(option.id)}];
    });
  }

  /** 握手与首个取件之间有短暂间隔。只等提示，不推迟平台回执、不转发正文、不改变已排队的归属。 */
  private async settlePoll(ids:string[]) {
    const end=Date.now()+200;
    for (let i=0;i<8 && !this.closed && Date.now()<end;i++) {
      if (!ids.some(id=>!this.available(id) && this.recent.has(id))) return;
      await delay(25);
    }
  }

  private notify(route:ReceiverRoute,to:Recipient,initial:Policy,key:string,reason:Feedback) {
    const {id}=route;
    const mark=this.privacyMarks.get(id);
    const choices=reason==='waiting' && !initial.private ? this.alternatives(route,to) : [];
    const connecting=choices.filter(o=>!this.available(o.id)).map(o=>o.id);
    return this.replies.send(route,to,key,()=>{
      if (reason==='unknown' && !this.notices.has(id+key)) return null;
      const now=this.now();
      const owner=this.journal.owner(id);
      if (!owner || owner.at<=now-DAY || owner.policy.revision!==initial.revision) return null;
      const current=owner.policy;
      const allowed=to.approval ? current.approverIds : current.senderIds;
      if (!current.chatIds.includes(to.chatId) || !allowed.includes(to.userId) || (to.card && !current.cards)) return null;
      const restricted=initial.private || this.privacyMarks.get(id)!==mark;
      const policy=restricted ? {...current,private:true} : current;
      if (reason==='waiting') {
        const state=this.journal.deliveryState(id,key,now);
        if (state==='offered') return feedback('syncing',policy,0,key,[]);
        if (state!=='waiting') return null;
      }
      // 握手本身不算在线。发送前重新核对真实取件、授权以及等待期间是否有隐私或绑定变更。
      const other=policy.private || !choices.length ? [] : this.alternatives(route,to)
        .filter(o=>this.available(o.id) && choices.some(c=>c.id===o.id && c.revision===o.revision && c.privacy===o.privacy))
        .map(o=>o.label);
      const count=reason==='status' && !policy.private ? this.journal.pending(id,now,to).count : 0;
      return feedback(reason,policy,count,key,other,to);
    },connecting.length ? this.settlePoll(connecting) : undefined);
  }

  rejectedRequest(id:string,code:ImSignalCode) {
    if (this.closed || !this.routes.has(id)) return;
    const policy=this.journal.owner(id)?.policy;
    if (policy) this.signals.note(id,policy.revision,code,this.now());
  }

  async receive(id:string,request:CallbackRequest):Promise<PlatformReply> {
    if (this.closed) return empty(503);
    const route=this.routes.get(id);
    if (!route) return empty(404);
    const now=this.now();
    const owner=this.journal.owner(id);
    const policy=owner?.policy;
    const mark=this.privacyMarks.get(id);
    const verified=receivePlatform(route.credentials,request,{now,chatIds:policy?.chatIds});
    const note=(code:ImSignalCode)=>{
      if (policy) this.signals.note(id,policy.revision,code,now);
    };
    if (!verified.ok) { note(verified.reason); return verified.reply; }
    if (verified.event.kind==='ignored' || verified.event.kind==='challenge') {
      note(verified.event.kind);
      return verified.reply;
    }
    if (!owner || !policy || owner.at<=now-DAY || policy.platform!==route.credentials.platform) return empty(503);
    const {event,reply}=verified;
    if (event.kind==='callback' && !policy.cards) { note('cardsOff'); return reply; }
    const cmd=commandOf(policy,event,{parseCommand,parseApprovalValue},note);
    if (!cmd || !event.userId) return reply;
    // 两个回调紧邻时，给上一次投递与下次长轮询之间的交接留出很短间隔。
    if (!this.available(id) && now-(this.recent.get(id)??0)<20_000) {
      for (let i=0;i<8 && !this.available(id) && !this.closed;i++) await delay(25);
      if (this.closed) return empty(503);
      const latest=this.journal.owner(id)?.policy;
      if (latest?.revision!==policy.revision) return empty(503);
      if (latest.private || this.privacyMarks.get(id)!==mark) policy.private=true;
      if (!this.available(id)) this.recent.delete(id);
    }
    // 延迟回执只保留会话与授权类别，不持有原消息、审批口令或回调正文。
    const to:Recipient={userId:event.userId,chatId:event.chatId,topicId:event.topicId,
      approval:cmd.type==='approval',card:event.kind==='callback'};
    const waiter=this.polls.get(id);
    const withdraw=event.kind==='message' && /^(?:ruddan|marina)\s+cancel\s+(Q-[A-F0-9]{16})$/i.exec(normalizeCommandText(event.text));
    const raw=copyRequest(request);
    const packet=cmd.type==='run' && validRun(cmd.prompt) ? {raw,private:policy.private} : null;
    const key=this.journal.record(id,event,now,packet,!!waiter);
    if (key==='duplicate') { note('duplicate'); return reply; }
    if (key==='busy') { note('rateLimited'); return empty(429); }
    if (key==='full') {
      note('rateLimited');
      // 不发送成功回执，也不把超出限额的正文留在数据库。
      const refusal=this.journal.record(id,event,now,null,false);
      if (refusal==='busy') return empty(429);
      void this.notify(route,to,policy,refusal,'busy');
      return reply;
    }
    let reason:Feedback;
    if (withdraw && withdraw[1]) {
      reason=this.journal.cancel(id,event,withdraw[1].toUpperCase(),this.now())?'cancelled':'locked';
    } else if (waiter && waiter.revision===policy.revision) {
      note('forwarded');
      waiter.deliver({key,at:now,raw,held:false,private:policy.private});
      // 只保留回执关联与目标，不留审批口令。超时后绝不把按钮再投递一次。
      const noticeKey=id+key;
      this.notices.set(noticeKey,setTimeout(()=>{
        if (!this.closed) void this.notify(route,to,policy,key,'unknown').finally(()=>this.notices.delete(noticeKey));
      },12_000).unref());
      return reply;
    } else {
      reason=packet?'waiting':cmd.type==='approval'?'approval':cmd.type==='status'?'status':'help';
    }
    note(reason==='waiting'?'held':'offline');
    void this.notify(route,to,policy,key,reason);
    return reply;
  }

  async close() {
    if (this.closed) return;
    this.closed=true;
    clearInterval(this.cleanup);
    for (const timer of this.notices.values()) clearTimeout(timer);
    for (const poll of this.polls.values()) poll.deliver(null);
    this.notices.clear();
    try { await this.replies.close(); }
    finally { this.journal.close(); }
  }
}
