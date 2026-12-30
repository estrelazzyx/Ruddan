import { randomUUID } from 'node:crypto';
import { RpcError, type EventEnvelope, type ImActivityState, type ThreadEventPayload } from '@marina/contracts';
import type { CallbackRequest, Command, PlatformReply } from '@marina/im-gateway';
import { BotDiagnostics } from './diagnostics.ts';
import type { ImSignalCode } from '@marina/contracts';
import { platformGateway } from './gateway.ts';
import { channelKey, deliveryRoute } from './topic.ts';
import { commandHelp } from './command-guide.ts';
import { pendingCheckpoint } from '../orchestrator/turn-checkpoint.ts';
import { agentSpec } from '../managed.ts';
import type { Orchestrator } from '../orchestrator/index.ts';
import { ReceiverClient } from './relay/client.ts';
import { saveWithReceiverCheck, setupReceiver } from './relay/setup.ts';
import { OfflineReview } from './relay/review.ts';
import { DAY, MAX_WAITING, commandOf, eventKeys, validRun, type Delivery } from './relay/protocol.ts';
import { Bindings, revision, type Rule } from './bindings.ts';
import { newTaskRef, type JobOutcome } from './progress.ts';
import { BotOutbox, privateMode, pendingItem, type Input, type Route } from './outbox.ts';

const reject = (status: number): PlatformReply => ({status,contentType:'text/plain; charset=utf-8',body:''});
type Job = Route & { cursor: number; input: string };
type QueuedInput = Input & { action:string; at:number };
type Result = 'started'|'replied'|'stale'|'failed'|'uncertain'|'busy';
const messages = {
  started:['任务已交给智能体，可在 Ruddan 查看进度。','Task assigned. Follow progress in Ruddan.'],
  discarded:['主机已丢弃离线任务，智能体未启动。','The host discarded the offline task. No agent was started.'],
  replied:['已提交这次决定。','Decision submitted.'],
  stale:['请求已处理、过期或不可用，请在 Ruddan 查看。','This request is closed or unavailable. Check Ruddan.'],
  failed:['任务未能启动，请在 Ruddan 检查项目与智能体。','Could not start this task. Check the project and agent in Ruddan.'],
  busy:['机器人已达并发上限。本次任务未排队，请稍后重新派活。','This bot is at capacity. This task was not queued. Send it again later.'],
  uncertain:['无法确认交付状态，请在 Ruddan 核对后再操作。','Delivery is unconfirmed. Check Ruddan before retrying.'],
  ready:['任务的本轮执行已结束，可在 Ruddan 查看结果。','This task finished its turn. Open Ruddan to review the result.'],
  stopped:['任务已停止。','Task stopped.'],
  unknown:['任务状态待核实，请先在 Ruddan 查看运行记录。','Task status is uncertain. Check the run history in Ruddan.'],
  checkpoint:['请在 Ruddan 中补存本轮检查点，无需重新派活。','Retry saving the checkpoint in Ruddan. Do not rerun the task.'],
  issue:['任务需要处理，请在 Ruddan 查看。','This task needs attention in Ruddan.'],
  question:['智能体需要你回答问题，请在 Ruddan 处理。','The agent has a question. Reply in Ruddan.'],
} as const;
function say(b: Rule, key: keyof typeof messages) { return messages[key][b.locale==='zh'?0:1]; }

/** 收到事件先验证并持久化，随后异步启动。出站重试永远不重新派活或产生第二次决定。 */
export class ChatBots {
  readonly repo: Bindings;
  readonly outbox: BotOutbox;
  private readonly core: Orchestrator;
  private readonly receiver:ReceiverClient;
  private readonly checking=new AbortController();
  private readonly request:typeof fetch;
  readonly offline:OfflineReview;
  readonly diagnostics:BotDiagnostics;
  private readonly unsubscribe;
  private readonly observing = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly inFlight = new Map<string,Promise<void>>();
  private closed = false;
  private lastPruned = 0;
  private scheduled = false;

  constructor(core: Orchestrator, dataDir: string, request: typeof fetch) {
    this.core=core;
    this.request=request;
    this.repo=new Bindings(core,dataDir);
    this.outbox=new BotOutbox(this.repo, request);
    this.offline=new OfflineReview(this.repo);
    this.receiver=new ReceiverClient(this.repo,request,(b,raw,delivery)=>this.accept(b.id,raw,delivery));
    this.diagnostics=new BotDiagnostics(this.repo,this.receiver,request);
    this.unsubscribe=core.subscribe(event=>this.observe(event));
  }

  recover() {
    const db = this.repo.db;
    this.repo.prune();
    // 可能已经影响会话或审批的操作不自动重放。用户可以核对对话后单独重试通知。
    this.core.store.db.transaction(()=>{
      const update=db.prepare("UPDATE im_inputs SET state=?,content=NULL,thread=coalesce(thread,?) WHERE id=? AND state='working'");
      // 对话、im_jobs、创建回执和准备阶段在同一事务提交。仅在首条指令尚未提交时继续。
      const resume=db.prepare(`UPDATE im_inputs SET state='queued' WHERE id=? AND at>? AND CASE WHEN json_valid(content) THEN (
        (thread IS NULL AND ? IS NULL AND json_extract(content,'$.beforeCreate')=1
          AND NOT EXISTS (SELECT 1 FROM im_jobs WHERE input=im_inputs.id))
        OR (thread=? AND json_extract(content,'$.beforeSend') IS NOT NULL)
      ) END`);
      for (const item of db.prepare("SELECT id,action,binding,revision,chat,actor FROM im_inputs WHERE state='working'").all()) {
        const run=item.action==='run';
        const receipt=(run||item.action==='approval') && this.core.store.getReceipt(
          (run?'rd-im-send-':'rd-im-answer-')+item.id);
        const created=run ? this.core.store.getReceipt('rd-im-create-'+item.id) : null;
        const original=created?.ok ? created.threadId??null : null;
        if (run && !receipt && (!created || original)) {
          const rule=this.repo.live(String(item.binding),String(item.revision));
          if (rule?.senderIds.includes(String(item.actor)) && deliveryRoute(String(item.chat),rule.chatIds)
            && resume.run(String(item.id),this.core.now()-DAY,original,original).changes) continue;
        }
        const confirmed = receipt && receipt.ok && (run || this.answerSubmitted(String(item.id)));
        update.run(confirmed ? (run?'started':'replied') : 'uncertain',
          original, String(item.id));
      }
    });
    db.prepare("UPDATE im_outputs SET state='uncertain' WHERE state='working'").run();
    for (const row of db.prepare('SELECT * FROM im_jobs WHERE active=1').all()) {
      const id = String(row.thread);
      // 等原派活在队列里重新核实，不能把停机前的空对话提前结为失败。
      if (db.prepare("SELECT 1 FROM im_inputs WHERE id=? AND thread=? AND state='queued'").get(String(row.input),id)) continue;
      this.observing.add(id);
      this.sync(id);
      const job = this.active(id);
      if (job && !this.core.store.getReceipt('rd-im-send-'+job.input)) this.finish(job,'failed');
    }
    this.offline.scheduleExpiry();
    this.receiver.recover();
    if (db.prepare("SELECT 1 FROM im_inputs WHERE state='queued'").get()) this.wake();
    if (db.prepare("SELECT 1 FROM im_outputs WHERE state='queued'").get()) this.outbox.wake();
  }

  async close() {
    this.closed = true;
    this.checking.abort();
    this.diagnostics.close();
    this.unsubscribe();
    this.offline.close();
    await Promise.allSettled([this.receiver.close(),this.outbox.close(),...this.inFlight.values()]);
  }

  settingsChanged() {
    this.outbox.settingsChanged();
    this.receiver.refreshPolicies();
  }

  save(input: unknown) {
    return saveWithReceiverCheck(this.repo,this.request,input,this.checking.signal,()=>this.commit(input));
  }

  private commit(input:unknown) {
    const {binding, changed} = this.repo.save(input);
    if (changed) { this.pruneJobs(binding.id); this.repo.changed(); }
    return binding;
  }

  remove(input: unknown) {
    const edit = revision(input);
    this.repo.remove(edit);
    this.pruneJobs(edit.id);
    this.repo.changed();
  }

  private pruneJobs(id: string) {
    this.diagnostics.forget(id);
    this.receiver.sync(id);
    this.offline.scheduleExpiry();
    this.outbox.abort(id);
    for (const thread of this.observing) if (!this.active(thread)) this.observing.delete(thread);
  }

  resolveOffline(raw:unknown) {
    const start=this.offline.resolve(raw,(rule,id,chat)=>{
      this.outbox.enqueue(rule,{chat,thread:null},'ack:'+id,'reply',say(rule,'discarded'));
    });
    if (start) this.wake();
  }

  setupReceiver(raw:unknown) {
    return setupReceiver(this.repo,this.request,raw,this.checking.signal,
      params=>this.commit(params),rule=>this.receiver.drained(rule));
  }

  rejectedRequest(id:string,code:ImSignalCode) {
    if (this.closed) return;
    const b=this.repo.find(id);
    if (b?.enabled && b.environmentId===this.core.environment.id) this.diagnostics.signals.note(id,b.revision,code,this.core.now());
  }

  receive(id: string, request: CallbackRequest): PlatformReply {
    return this.accept(id,request);
  }

  private accept(id: string, request: CallbackRequest, delivery?:Delivery): PlatformReply {
    if (this.closed) return reject(503);
    const b = this.repo.find(id);
    if (!b || !b.enabled || b.environmentId!==this.core.environment.id) return reject(404);
    const saved = this.repo.bundle(b);
    if (!saved) return reject(503);
    // 两个入口互斥。外部请求不能指定验证时刻或把自己的请求伪装成离线件。
    if (!!saved.relay!==!!delivery) {
      if (!delivery) this.diagnostics.signals.note(id,b.revision,'wrongRoute',this.core.now());
      return reject(404);
    }
    const held=!!delivery?.held;
    const gateway=platformGateway();
    const receipt = gateway.receivePlatform(saved.config,request,{chatIds:b.chatIds,
      ...(held ? {now:delivery!.at} : {})});
    const note=(code:ImSignalCode)=>this.diagnostics.signals.note(id,b.revision,code,this.core.now());
    if (!receipt.ok) { note(receipt.reason); return receipt.reply; }
    const {event,reply} = receipt;
    if (event.kind==='callback' && b.approvalCards===false) { note('cardsOff'); return reply; }
    const actor=event.userId;
    const cmd=commandOf(b,event,gateway,note);
    if (!actor || !cmd) return reply;
    if (held && (cmd.type!=='run' || !validRun(cmd.prompt))) return reply;
    const now = this.core.now();
    if (now-this.lastPruned>3600_000) { this.repo.prune(); this.lastPruned=now; }
    const db = this.repo.db;
    const {eventId,source}=eventKeys(event);
    if (this.repo.guarded(id,eventId,source) ||
        db.prepare('SELECT 1 FROM im_inputs WHERE binding=? AND event=?').get(id,eventId) ||
        (source && db.prepare('SELECT 1 FROM im_inputs WHERE binding=? AND source_message=?').get(id,source))) {
      note('duplicate');
      return reply;
    }
    if (Number(db.prepare('SELECT count(*) AS n FROM im_inputs WHERE binding=? AND at>=?').get(id,now-60_000)?.n)>=60) {
      note('rateLimited');
      return reject(429);
    }
    // 从睡眠恢复、计时器尚未来得及运行时，过期项不能占用同步容量。
    if (held && this.repo.expireOffline()) this.repo.changed();
    if (held && Number(db.prepare("SELECT count(*) AS n FROM im_inputs WHERE binding=? AND state='held'").get(id)?.n)>=MAX_WAITING) {
      note('rateLimited');
      return reject(429);
    }
    const invalid = cmd.type==='run' && !validRun(cmd.prompt);
    const hide = !!delivery?.private || privateMode(this.repo,b) || !this.core.settings().notifications.enabled;
    const action = invalid ? {type:'help'} :
      hide && (cmd.type==='status'||cmd.type==='run') ? { ...cmd, privateAtReceipt:true } : cmd;
    db.prepare(`INSERT OR IGNORE INTO im_inputs(id,binding,revision,event,actor,chat,action,content,state,at,source_message)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),id,b.revision,eventId,actor,
        channelKey(event.chatId,event.topicId),action.type,JSON.stringify(action),held?'held':'queued',held?Math.min(delivery!.at,now):now,source);
    note(held?'held':invalid?'invalidRun':'accepted');
    if (held) {
      this.offline.scheduleExpiry();
      if (delivery?.recheck) this.outbox.enqueue(b,{chat:channelKey(event.chatId,event.topicId),thread:null},
        'handoff:'+id+':'+eventId,'reply',b.locale==='en'?'Connection interrupted. Task saved for review on the host.':
          '连接中断，任务已留在主机等待核对，尚未启动。');
    }
    else this.wake();
    this.repo.changed();
    return reply;
  }

  private wake() {
    if (this.closed || this.scheduled) return;
    this.scheduled = true;
    setImmediate(()=>{
      this.scheduled = false;
      if (this.closed) return;
      try { this.pump(); }
      catch { console.error('[ruddan] 无法读取机器人待办，请在本机检查记录。'); }
    });
  }

  /** 每个机器人依次派活。为人作出的决定留出独立通道，避免被慢速程序解析阻塞。 */
  private pump() {
    const replies = 'reply';
    while (!this.closed) {
      const busy = [...this.inFlight.keys()].filter(key=>key!==replies);
      const slots:string[] = [];
      const params:string[] = [];
      if (!this.inFlight.has(replies)) slots.push("action<>'run'");
      if (busy.length<4) {
        const skip=busy.length ? ' AND binding NOT IN ('+busy.map(()=>'?').join(',')+')' : '';
        slots.push("(action='run'"+skip+")");
        params.push(...busy);
      }
      if (!slots.length) return;
      const input=this.repo.db.prepare(`UPDATE im_inputs SET state='working',
        content=CASE WHEN action='run' AND thread IS NULL THEN json_set(content,'$.beforeCreate',1) ELSE content END WHERE rowid=(
        SELECT rowid FROM im_inputs WHERE state='queued' AND (${slots.join(' OR ')}) ORDER BY rowid LIMIT 1)
        RETURNING *`).get(...params) as unknown as QueuedInput|undefined;
      if (!input) return;
      const key=input.action==='run'?input.binding:replies;
      const done=Promise.resolve().then(()=>this.process(input)).catch(()=>{
        console.error('[ruddan] 无法完成机器人事件，请在本机检查记录。');
      }).finally(()=>{
        this.inFlight.delete(key);
        this.repo.changed();
        this.wake();
      });
      this.inFlight.set(key,done);
    }
  }

  private async process(input:QueuedInput) {
    const b = this.repo.live(input.binding,input.revision);
    if (!b) { this.endInput(input,'cancelled'); return; }
    // 恢复入队后可能再次停机。按最初收件时间核对，不能因重新出队延长自动启动期限。
    if (input.action==='run' && !input.thread && input.at<=this.core.now()-DAY) {
      this.endInput(input,'stale');
      return;
    }
    const cmd = JSON.parse(input.content) as Command & {privateAtReceipt?:boolean};
    let result: Result;
    try {
      if (cmd.type==='run') result = await this.run(input,b,cmd.prompt,!!cmd.privateAtReceipt);
      else if (cmd.type==='approval') result = await this.approve(input,b,cmd);
      else result = 'replied';
    } catch { result='uncertain'; }
    // 关机打断解析时保留原队列项，由启动核对决定是否可以继续。
    if (this.closed && cmd.type==='run' && result==='uncertain') return;
    if (!this.repo.live(input.binding,input.revision)) return;
    this.core.store.db.transaction(()=>{
      this.endInput(input,result==='busy'?'failed':result);
      if (cmd.type==='run' && input.thread && result!=='started' && !this.core.store.getReceipt('rd-im-send-'+input.id)) {
        this.repo.db.prepare('UPDATE im_jobs SET active=0,outcome=? WHERE thread=? AND input=? AND active=1')
          .run(result==='failed'?'failed':'unknown',input.thread,input.id);
        this.observing.delete(input.thread);
      }
      if (cmd.type==='status') {
        this.outbox.enqueue(b,input,'check:'+input.id,'status',cmd.privateAtReceipt ? '-' : cmd.taskRef??'*');
      } else if (result!=='started') {
        const reply=cmd.type==='help' ? commandHelp(b,deliveryRoute(input.chat,b.chatIds)??undefined) : say(b,result);
        // 成功的答复使用独立回执。不把早期版本通用的 ack（也用于过期或失败）当成已提交。
        let key='ack:'+input.id;
        if (cmd.type==='approval' && result==='replied') key='submitted:'+input.id;
        // 任务监听器可能已安排此通知。同一次答复只提示一次。
        if (cmd.type==='approval' && result==='uncertain' && input.thread) key='unconfirmed:'+input.thread;
        this.outbox.enqueue(b,input,key,'reply',reply);
      }
    });
  }

  private endInput(input: Input, state: ImActivityState) {
    this.repo.db.prepare("UPDATE im_inputs SET content=NULL,state=?,thread=? WHERE id=? AND state='working'")
      .run(state,input.thread,input.id);
  }

  // 在首次发送前核对创建事务的游标。只要有后续操作、启动迹象、账号或目录变化就不再接管。
  private untouched(input:Input, b:Rule, id:string) {
    const {core,repo}=this;
    const created=core.store.getReceipt('rd-im-create-'+input.id);
    const thread=core.store.getThread(id);
    if (!created?.ok || created.threadId!==id || !thread || thread.isArchived || thread.status!=='idle' || thread.mode!=='supervised' ||
        thread.projectId!==b.projectId || thread.cwd!==b.projectId || thread.driverId!==b.driverId ||
        thread.provider.instanceId!==(b.providerInstanceId??null) || thread.model!==(b.model??null) ||
        thread.effort!==b.effort || core.hasSession(id) || core.store.getReceipt('rd-im-send-'+input.id)) return false;
    return !!repo.db.prepare(`SELECT 1 FROM im_inputs i JOIN im_jobs j ON i.id=j.input AND i.thread=j.thread
      JOIN managed_agents m ON m.thread=i.thread JOIN threads t ON t.id=i.thread
      WHERE i.id=? AND i.binding=? AND i.revision=? AND i.state='working' AND i.thread=? AND i.at>?
      AND j.binding=i.binding AND j.revision=i.revision AND j.chat=i.chat AND j.actor=i.actor AND j.active=1
      AND j.cursor=? AND json_extract(i.content,'$.beforeSend')=j.cursor AND t.turn_count=0
      AND m.source='im' AND m.owner=i.binding`).get(input.id,b.id,b.revision,id,core.now()-DAY,thread.lastSeq);
  }

  private async run(input: Input,b: Rule,prompt: string,hidden: boolean): Promise<Result> {
    const {core,repo}=this;
    if (!b.senderIds.includes(input.actor) || !core.modules.projects.byRoot(b.projectId) ||
        core.modules.projects.realPath(b.projectId)!==b.projectId) return 'failed';
    if (input.thread) {
      if (!validRun(prompt) || !this.untouched(input,b,input.thread)) return 'uncertain';
      agentSpec(core,b);
      if (hidden || privateMode(repo,b) || !core.settings().notifications.enabled) {
        repo.db.prepare('UPDATE im_jobs SET task_ref=NULL WHERE thread=?').run(input.thread);
      }
      return this.send(input,b,input.thread,prompt);
    }
    if (Number(repo.db.prepare('SELECT count(*) AS n FROM im_jobs WHERE binding=? AND active=1').get(b.id)?.n)>=12) return 'busy';
    const ref = hidden || privateMode(repo,b) || !core.settings().notifications.enabled ? null : newTaskRef(repo);
    const created = await core.execute({
      type:'thread.create',commandId:'rd-im-create-'+input.id, projectRoot:b.projectId,worktree:'root',
      title:'['+b.name+'] '+prompt.replace(/\s+/g,' ').slice(0,80)+(ref ? ' · '+ref : ''), ...agentSpec(core,b),
    },{createSignal:this.checking.signal,bindNewThread:(thread,sink)=>{
      if (this.closed || !repo.live(b.id,b.revision) || core.store.getThread(thread)?.projectId!==b.projectId) {
        throw new RpcError('conflict','机器人或项目已变化。');
      }
      repo.db.prepare("INSERT INTO managed_agents VALUES(?,'im',?)").run(thread,b.id);
      const event=sink.add(thread,{type:'notice',message:'[Ruddan] '+b.name+' · '+b.platform+' · 外部任务，使用监督模式',
        source:{external:true,origin:'im',triggerId:'im:'+b.platform+':'+input.id}});
      // 解析期间可能短暂开启过隐私。使用持久化的选择，不沿用解析前的副本。
      const pending=repo.db.prepare(`UPDATE im_inputs SET thread=?,content=json_set(json_remove(content,'$.beforeCreate'),'$.beforeSend',?)
        WHERE id=? AND state='working' AND thread IS NULL RETURNING json_extract(content,'$.privateAtReceipt') AS hidden`)
        .get(thread,event.seq,input.id);
      if (!pending) throw new RpcError('conflict','该任务已处理或被撤回。');
      repo.db.prepare(`INSERT INTO im_jobs(thread,binding,revision,chat,actor,input,active,cursor,task_ref)
        VALUES(?,?,?,?,?,?,1,?,?)`).run(thread,b.id,b.revision,input.chat,input.actor,input.id,event.seq,
          pending.hidden || privateMode(repo,b) || !core.settings().notifications.enabled ? null : ref);
    }});
    if (!created.ok || !created.threadId) return 'failed';
    input.thread=created.threadId;
    return this.send(input,b,created.threadId,prompt);
  }

  private async send(input:Input,b:Rule,thread:string,prompt:string):Promise<Result> {
    const {core,repo}=this;
    const job = this.active(thread);
    if (this.closed || !job || !repo.live(b.id,b.revision)) return 'uncertain';
    this.observing.add(thread);
    const sent=await core.execute({type:'thread.send',threadId:thread,commandId:'rd-im-send-'+input.id,text:prompt});
    if (!sent.ok) {
      repo.db.prepare("UPDATE im_jobs SET active=0,outcome='failed' WHERE thread=?").run(thread);
      this.observing.delete(thread);
      return 'failed';
    }
    return 'started';
  }

  /** 本机命令回执证明决定已入库。只有对应的答复确实交给驱动，才可向聊天端报告已提交。 */
  private answerSubmitted(input: string) {
    const db=this.repo.db;
    const pending=db.prepare(`SELECT thread,content IS NULL AS settled,
        CASE WHEN json_valid(content) THEN json_extract(content,'$.item') END AS item,
        CASE WHEN json_valid(content) THEN json_extract(content,'$.afterEffect') END AS afterEffect
      FROM im_inputs
      WHERE id=? AND action='approval' AND state='working'`).get(input);
    if (!pending) return false;
    // 结算后正文和一次性按钮都会清理。如入站状态需要重建，只认本次明确的提交回执。
    if (pending.settled) return !!db.prepare("SELECT 1 FROM im_outputs WHERE dedupe=? AND action='reply'")
      .get('submitted:'+input);
    if (typeof pending.thread!=='string' || typeof pending.item!=='string' ||
        typeof pending.afterEffect!=='number' || pending.afterEffect<0) return false;
    const row=db.prepare(`SELECT e.status FROM inbox_items p
      JOIN outbox_effects e ON e.thread_id=p.thread_id AND e.id>?
      WHERE p.id=? AND p.thread_id=?
        AND json_extract(e.effect,'$.type')='respond' AND json_extract(e.effect,'$.requestId')=p.request_id
      ORDER BY e.id LIMIT 1`).get(pending.afterEffect,pending.item,pending.thread);
    return row?.status==='done';
  }

  private async approve(input: Input,b: Rule,cmd: Extract<Command,{type:'approval'}>): Promise<Result> {
    if (!b.approverIds.includes(input.actor)) return 'stale';
    const token=cmd.inboxItemId;
    const current=pendingItem(this.repo,b,input.chat,token);
    if (!current) return 'stale';
    const {item,options}=current;
    input.thread=item.threadId;
    const locked=this.core.store.db.transaction(()=>{
      const claim=this.repo.db.prepare('UPDATE im_choices SET claimed=? WHERE token=? AND claimed IS NULL').run(input.id,token);
      // 消费的一次性按钮不再保存。用待办和当前队尾限定核对范围，避免重启时把旧决定误当成本次投递。
      if (claim.changes) this.repo.db.prepare(`UPDATE im_inputs SET thread=?,
        content=json_object('item',?,'afterEffect',(SELECT coalesce(max(id),0) FROM outbox_effects))
        WHERE id=? AND state='working'`).run(item.threadId,item.id,input.id);
      return !!claim.changes;
    });
    if (!locked) return 'stale';
    const result=await this.core.execute({type:'inbox.respond',itemId:item.id,commandId:'rd-im-answer-'+input.id,
      response:{optionId:options[cmd.decision]}},{approvalActor:'im:'+b.platform+':'+input.actor});
    if (!result.ok) return 'stale';
    return this.answerSubmitted(input.id) ? 'replied' : 'uncertain';
  }

  private active(thread: string): Job | undefined {
    return this.repo.db.prepare('SELECT * FROM im_jobs WHERE thread=? AND active=1').get(thread) as unknown as Job | undefined;
  }

  private observe(event: EventEnvelope) {
    const {threadId, payload}=event;
    if (!this.observing.has(threadId) || this.closed) return;
    if (payload.type==='inbox.resolved') this.outbox.resolved(payload.itemId);
    if (this.dirty.has(threadId)) return;
    if (!(payload.type==='error' && payload.responseUnconfirmed) &&
        !['message.delivery','thread.state','permission.request','question','rate.limited','session.exited','thread.archived','turn.end'].includes(payload.type)) return;
    this.dirty.add(threadId);
    queueMicrotask(()=>{
      this.dirty.delete(threadId);
      if (this.closed) return;
      try { this.sync(threadId); }
      catch { console.error('[ruddan] 无法写入机器人通知，将在下次状态变化时核对'); }
    });
  }

  private sync(thread: string) {
    const job=this.active(thread);
    if (!job) return;
    const b=this.repo.live(job.binding,job.revision);
    if (!b) return;
    const events=this.repo.db.prepare(`SELECT seq,payload FROM events WHERE stream_id=? AND seq>? AND
      json_extract(payload,'$.type') IN ('message.delivery','thread.state','permission.request','question','rate.limited','session.exited','thread.archived','turn.end','turn.started','error')
      ORDER BY seq`).all(thread,job.cursor);
    if (!events.length) return;
    this.repo.changed();
    this.core.store.db.transaction(()=>{
      for (const e of events) {
        const p=JSON.parse(String(e.payload)) as ThreadEventPayload;
        job.cursor=Number(e.seq);
        // 只跟踪由该次入站产生的第一轮。机主随后的私人对话不会转发给平台。
        if (p.type==='turn.started' && p.turnId!=='1') { this.finish(job,'unknown'); break; }
        // 本机调度受理不等于提供方收件。保留名额与首轮监听，迟到的明确结果仍可结算。
        if (p.type==='message.delivery' && p.messageId==='rd-im-send-'+job.input) {
          if (p.state==='sent') this.outbox.enqueue(b,job,'ack:'+job.input,'reply',say(b,'started'));
          if (p.state==='unconfirmed') {
            this.repo.db.prepare("UPDATE im_jobs SET outcome='unknown' WHERE thread=? AND active=1").run(thread);
            this.repo.db.prepare("UPDATE im_inputs SET state='uncertain',content=NULL WHERE id=? AND state IN ('working','started')").run(job.input);
            this.outbox.clearProgress(job,'pending');
            this.outbox.enqueue(b,job,'unconfirmed:'+thread,'failed',say(b,'unknown'));
          }
        }
        if (p.type==='error' && p.responseUnconfirmed) {
          this.repo.db.prepare("UPDATE im_jobs SET outcome='unknown' WHERE thread=? AND active=1").run(thread);
          this.outbox.clearProgress(job,'pending');
          this.outbox.enqueue(b,job,'unconfirmed:'+thread,'failed',say(b,'unknown'));
        }
        if (p.type==='permission.request' || p.type==='question') {
          const item=this.core.store.listOpenInboxItems(thread).find(item=>item.requestId===p.requestId);
          if (!item) continue;
          if (p.type==='permission.request') this.outbox.approval(b,job,item);
          else this.outbox.enqueue(b,job,'question:'+item.id,'question',say(b,'question'));
        }
        if (p.type==='rate.limited') this.outbox.enqueue(b,job,'quota:'+thread+':'+e.seq,'rateLimited',say(b,'issue'));
        if (p.type==='thread.state' && p.reason==='turn:completed') { this.finish(job,'ready'); break; }
        if (p.type==='thread.state' && p.reason==='checkpoint-failed') {
          this.outbox.enqueue(b,job,'checkpoint:'+thread,'failed',say(b,'checkpoint'));
          continue; // 补存成功时原回合才真正结束，继续跟踪同一任务。
        }
        // 补存只依赖工作树，期间智能体进程退出也不会丢掉已完成的工作。
        if (p.type==='session.exited' && pendingCheckpoint(this.core.store.db,thread)?.turnId==='1') continue;
        if (p.type==='turn.end' && p.reason==='stopped') { this.finish(job,'stopped'); break; }
        if (p.type==='thread.state' && (p.reason==='recovered'||p.reason==='background:incomplete')) {
          this.finish(job,'unknown'); break;
        }
        if ((p.type==='turn.end' && p.reason!=='completed') || p.type==='session.exited' || p.type==='thread.archived' ||
          (p.type==='thread.state' && (p.status==='failed' || p.reason==='provider:cancelled'))) {
          this.finish(job,'failed'); break;
        }
      }
      this.repo.db.prepare('UPDATE im_jobs SET cursor=? WHERE thread=?').run(job.cursor,thread);
    });
  }

  private finish(job: Job, outcome: JobOutcome) {
    const b=this.repo.live(job.binding,job.revision);
    const action = outcome==='ready' ? 'ready' : 'failed';
    this.repo.db.prepare('UPDATE im_jobs SET active=0,outcome=? WHERE thread=?').run(outcome,job.thread);
    if (outcome==='ready') {
      this.repo.db.prepare("UPDATE im_inputs SET state='started' WHERE id=? AND state='uncertain'").run(job.input);
    }
    this.observing.delete(job.thread);
    this.outbox.clearProgress(job,outcome);
    const key=outcome==='unknown' ? 'unconfirmed:' : 'end:';
    if (b) this.outbox.enqueue(b,job,key+job.thread,action,say(b,outcome==='failed'?'issue':outcome));
  }
}
