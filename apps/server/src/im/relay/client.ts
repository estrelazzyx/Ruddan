import type { ImSignal } from '@marina/contracts';
import { readSignal } from '../signals.ts';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Bindings, Rule } from '../bindings.ts';
import { BATCH_BYTES, DAY, installation, LIVE_TTL, original, type Delivery, type Policy, type Pull, type RelayLink } from './protocol.ts';
import type { CallbackRequest, PlatformReply } from '@marina/im-gateway';

interface Connection {
  rule:Rule;
  link:RelayLink;
  stop:AbortController;
  done:Promise<void>;
  nonce?:string;
  emptyAt?:number;
  diagnostics?:boolean;
  latest?:ImSignal;
}

type Accept=(rule:Rule,req:CallbackRequest,delivery:Delivery)=>PlatformReply;
function policyOf(repo:Bindings,rule:Rule):Policy {
  const config=repo.core.settings().notifications;
  return {platform:rule.platform,revision:rule.revision,chatIds:rule.chatIds,senderIds:rule.senderIds,
    approverIds:rule.approverIds,locale:rule.locale,private:rule.privacy||config.privacyMode||!config.enabled,
    cards:rule.approvalCards!==false};
}
function invalid():never { throw new Error('收件机响应无法核对'); }

async function read(response:Response,signal:AbortSignal):Promise<{nonce:string;revision:string;delivery:Delivery|null;signal?:unknown}> {
  const stream=response.body?.getReader();
  if (!stream || response.status!==200 || Number(response.headers.get('content-length'))>BATCH_BYTES) {
    void stream?.cancel().catch(()=>{});
    return invalid();
  }
  const abort=()=>void stream.cancel().catch(()=>{});
  signal.addEventListener('abort',abort,{once:true});
  try {
    const chunks:Uint8Array[]=[];
    let n=0;
    while (true) {
      signal.throwIfAborted();
      const row=await stream.read();
      if (row.done) break;
      n+=row.value.byteLength;
      if (n>BATCH_BYTES) { abort(); return invalid(); }
      chunks.push(row.value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,n)));
  } finally { signal.removeEventListener('abort',abort);stream.releaseLock(); }
}

async function exchange(request:typeof fetch,c:Connection,body:Pull|{pause:string}|{disconnect:string},signal:AbortSignal) {
  // 只把收件机自己的独立令牌发往显式配置的源。平台密钥、目录和对话正文不随轮询上行。
  const pending=request(c.link.url+'/api/im-receiver/'+c.rule.id,{method:'POST',signal,redirect:'error',
    credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',headers:{
      authorization:'Bearer '+c.link.token,'content-type':'application/json',
    },body:JSON.stringify(body)});
  let abort!:()=>void;
  const stopped=new Promise<never>((_,reject)=>{abort=()=>reject(new Error('收件连接中断'));});
  signal.throwIfAborted();
  signal.addEventListener('abort',abort,{once:true});
  try { return await Promise.race([pending,stopped]); }
  finally { signal.removeEventListener('abort',abort); }
}

/** 只有本机用户显式启用后才建立单一出站长轮询。重连同步旧任务，不直接发送写操作。 */
export class ReceiverClient {
  private readonly repo:Bindings;
  private readonly request:typeof fetch;
  private readonly accept:Accept;
  private readonly running=new Map<string,Connection>();
  private readonly closing=new Set<Promise<void>>();
  private closed=false;
  constructor(repo:Bindings,request:typeof fetch,accept:Accept) {
    this.repo=repo;
    this.request=request;
    this.accept=accept;
  }

  recover() {
    for (const row of this.repo.db.prepare("SELECT id FROM im_bindings WHERE json_extract(rules,'$.enabled')=1").all()) {
      this.sync(String(row.id));
    }
  }
  /** 新收件机只接新任务。等到原机明确交完待办，并且没有断开或停留在睡眠前的状态。 */
  drained(rule:Rule) {
    const conn=this.running.get(rule.id);
    if (!conn || conn.rule.revision!==rule.revision || !conn.emptyAt) return false;
    const elapsed=Date.now()-conn.emptyAt;
    return elapsed>=0 && elapsed<21_000;
  }
  diagnostic(rule:Rule) {
    const conn=this.running.get(rule.id);
    if (!conn || conn.rule.revision!==rule.revision) return;
    return {supported:conn.diagnostics,signal:readSignal(conn.latest,this.repo.core.now())};
  }
  sync(id:string) {
    if (this.closed) return;
    const prev=this.running.get(id);
    const b=this.repo.find(id);
    const link=b && this.repo.bundle(b)?.relay;
    if (prev) {
      this.running.delete(id);
      prev.stop.abort();
      const retire=!b?.enabled || prev.rule.revision!==b.revision || !link ||
        prev.link.url!==link.url || prev.link.token!==link.token;
      if (retire) {
        // 只暂停原版本。旧连接的迟到请求不能清掉新配置。
        const done=exchange(this.request,prev,{pause:prev.rule.revision},AbortSignal.timeout(3_000))
          .then(res=>res.body?.cancel()).catch(()=>{}).finally(()=>this.closing.delete(done));
        this.closing.add(done);
      }
    }
    this.repo.connection(id,null);
    if (!link || !b?.enabled || b.environmentId!==this.repo.core.environment.id) return;
    const c:Connection={rule:b,link,stop:new AbortController(),done:Promise.resolve()};
    this.running.set(id,c);
    c.done=this.run(c);
  }

  private async run(c:Connection) {
    const {rule,stop:{signal}}=c;
    let ack:string|undefined;
    let hello=true;
    let failures=0;
    while (!signal.aborted) {
      const before=Date.now();
      try {
        const nonce=randomUUID();
        c.nonce=nonce;
        const bundle=this.repo.bundle(rule);
        if (!bundle || bundle.relay?.token!==c.link.token || bundle.relay.url!==c.link.url) invalid();
        const request:Pull={nonce,installation:installation(c.link.token,bundle.config,nonce),policy:policyOf(this.repo,rule),hello,ack,diagnostics:true};
        const deadline=AbortSignal.any([signal,AbortSignal.timeout(21_000)]);
        const response=await exchange(this.request,c,request,deadline);
        const result=await read(response,deadline);
        deadline.throwIfAborted();
        if (!this.repo.live(rule.id,rule.revision)) break;
        if (result.nonce!==request.nonce || result.revision!==rule.revision) invalid();
        c.diagnostics=Object.hasOwn(result,'signal');
        c.latest=readSignal(result.signal,this.repo.core.now());
        const delivery=result.delivery;
        c.emptyAt=delivery===null && Date.now()-before<=21_000 ? Date.now() : undefined;
        ack=undefined;
        if (delivery!==null) {
          const age=this.repo.core.now()-delivery.at;
          if (!/^Q-[A-F0-9]{16}$/.test(delivery.key) || typeof delivery.held!=='boolean' || typeof delivery.private!=='boolean' ||
            !Number.isSafeInteger(delivery.at) || age< -30_000 || age>=DAY) invalid();
          // 睡眠后读到的旧长轮询响应也只能进入人工核对，不能作为在线审批使用。
          const held=delivery.held || age>=LIVE_TTL || Date.now()-before>21_000;
          const reply=this.accept(rule,original(delivery.raw),{...delivery,held,recheck:!!delivery.recheck || !delivery.held && held});
          if (reply.status<200 || reply.status>=300) invalid();
          ack=delivery.key;
        }
        this.repo.connection(rule.id,'online');
        failures=0;
        // 防止错误代理对空轮询立即返回导致空转。
        if (!hello && !delivery && Date.now()-before<500) await delay(500,undefined,{signal,ref:false});
        hello=false;
      } catch {
        c.emptyAt=undefined;
        if (signal.aborted || this.closed) break;
        this.repo.connection(rule.id,'offline');
        hello=true;
        const wait=Math.min(12_000,500*2**Math.min(5,failures++))*(randomInt(800,1201)/1000);
        await delay(wait,undefined,{signal,ref:false}).catch(()=>{});
      }
    }
  }

  refreshPolicies() {
    for (const id of [...this.running.keys()]) this.sync(id);
  }

  async close() {
    this.closed=true;
    const all=[...this.running.values()];
    for (const conn of all) conn.stop.abort();
    this.running.clear();
    // 对端看到 HTTP 断开可能晚于关机。只结束对应的轮询，保留授权与队列，不撤销重连后的新请求。
    const leave=all.map(async c=>{
      if (!c.nonce) return;
      const reply=await exchange(this.request,c,{disconnect:c.nonce},AbortSignal.timeout(500));
      await reply.body?.cancel();
    });
    await Promise.allSettled([...leave,...all.map(c=>c.done),...this.closing]);
  }
}
