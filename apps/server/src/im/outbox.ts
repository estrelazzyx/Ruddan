import { randomBytes, randomUUID } from 'node:crypto';
import { RpcError, type ImActivity, type ImRevision } from '@marina/contracts';
import { GENERIC_NOTICE, type NoticeKind } from '@marina/im-gateway/model';
import { deliveryOutcome, platformGateway } from './gateway.ts';
import { deliveryRoute } from './topic.ts';
import type { InboxItem } from '../store.ts';
import { CARD_TTL } from './retention.ts';
import type { Bindings, Rule } from './bindings.ts';
import { privateProgress, statusText, taskRef, type JobOutcome } from './progress.ts';

export type Route = { thread: string; chat: string; binding: string; revision: string };
export type Input = Omit<Route,'thread'> & { id: string; content: string; actor: string; thread: string | null };
interface Output extends Omit<Input,'actor'> {
  token: string | null; action: 'reply' | 'status' | NoticeKind; dedupe: string; at: number; expose_ref: number;
}
interface Delivery { out: Output; controller: AbortController; done: Promise<void> }
const MAX_ACTIVE = 6;
const inactive = "state IN ('queued','working','failed','uncertain')";

export function privateMode(repo: Bindings, rule: Rule) {
  return rule.privacy || repo.core.settings().notifications.privacyMode;
}

/** 驱动明确约定的一次性允许与拒绝。永不选择 always、acceptForSession 或不认识的选项。 */
export function choices(item: InboxItem, driver: string) {
  if (item.kind !== 'approval' || item.resolvedAt !== null || !item.options) return null;
  const known = driver === 'claude' ? ['allow','deny'] : driver === 'opencode' ? ['once','reject'] :
    driver === 'codex' ? ['accept','decline'] : null;
  if (!known) return null;
  const [yes,no] = known;
  const safe = (id: string, behavior: 'allow'|'deny') => item.options!.filter(a=>a.id===id).length === 1 &&
    item.options!.some(a=>a.id===id && (a.behavior===undefined || a.behavior===behavior));
  return safe(yes!,'allow') && safe(no!,'deny') ? { approve:yes!,reject:no! } : null;
}

function allowing(repo: Bindings, rule: Rule, kind: NoticeKind) {
  const pref = repo.core.settings().notifications;
  return pref.enabled && pref.kinds[kind==='rateLimited'?'quota':kind] && !privateMode(repo,rule);
}

function card(item: InboxItem) {
  // 明确显示参数边界。内容太长或含双向覆盖字符时只允许在 Ruddan 查看原始请求。
  const parts = [item.summary, ...(item.detail?.command ? [JSON.stringify(item.detail.command)] : []),
    ...(item.detail?.paths?.length ? [JSON.stringify(item.detail.paths)] : [])];
  const text = parts.join('\n');
  return text.length <= 900 && !/[\u202a-\u202e\u2066-\u2069]/u.test(text) ? text : null;
}

export function pendingItem(repo: Bindings, b: Rule, chat: string, code: string) {
  if (!allowing(repo,b,'approval') || !b.approverIds.length) return null;
  const row = repo.db.prepare(`SELECT c.item,c.thread FROM im_choices c JOIN im_jobs j ON j.thread=c.thread
    WHERE c.token=? AND c.binding=? AND c.revision=? AND c.chat=? AND c.expiry>? AND c.claimed IS NULL
    AND j.binding=c.binding AND j.revision=c.revision AND j.chat=c.chat AND j.active=1`)
    .get(code,b.id,b.revision,chat,repo.core.now());
  if (!row) return null;
  const item = repo.core.store.getInboxItem(String(row.item));
  const thread = repo.core.store.getThread(String(row.thread));
  if (!thread || thread.isArchived || thread.mode !== 'supervised' || !item || item.threadId !== thread.id) return null;
  const options = choices(item,thread.driverId);
  return options ? {item,options} : null;
}

export class BotOutbox {
  private readonly repo: Bindings;
  private readonly request: typeof fetch;
  private readonly active = new Map<string, Delivery>();
  private readonly tokenScopes = new Map<string, object>();
  private closed = false;
  constructor(repo: Bindings, request: typeof fetch) {
    this.repo = repo;
    this.request = request;
    // 旧版可能留下已结算任务的启动提示。只收回这一条，不影响审批答复和失败结论。
    repo.db.prepare(`UPDATE im_outputs AS o SET state='stale',content=NULL WHERE ${inactive}
      AND action='reply' AND thread IS NOT NULL AND EXISTS (
        SELECT 1 FROM im_jobs j JOIN im_inputs i ON i.id=j.input
        WHERE j.thread=o.thread AND j.active=0 AND i.state='started' AND o.dedupe='ack:'||j.input
      )`).run();
    this.settingsChanged();
  }

  abort(binding: string) {
    this.tokenScopes.delete(binding);
    this.active.get(binding)?.controller.abort();
  }
  async close() {
    this.closed = true;
    const running = [...this.active.values()];
    for (const {controller} of running) controller.abort();
    await Promise.all(running.map(task=>task.done));
    this.tokenScopes.clear();
  }

  /** Disabling chat approval is irreversible for old buttons, even if re-enabled immediately. */
  settingsChanged() {
    this.repo.changed();
    const pref = this.repo.core.settings().notifications;
    const disabled = (Object.keys(GENERIC_NOTICE) as NoticeKind[]).filter(kind =>
      !pref.enabled || !pref.kinds[kind === 'rateLimited' ? 'quota' : kind]);
    if (!pref.privacyMode && !disabled.length) return;
    const db = this.repo.db;
    this.repo.core.store.db.transaction(()=>{
      if (pref.privacyMode || disabled.includes('approval')) db.prepare('DELETE FROM im_choices').run();
      if (disabled.length) db.prepare(`UPDATE im_outputs SET state='stale',content=NULL,token=NULL
        WHERE ${inactive} AND action IN (${disabled.map(()=>'?').join(',')})`).run(...disabled);
      if (pref.privacyMode || !pref.enabled) {
        // 重新开启通知或关闭隐私都不能使队列里已经隐去的编号重新出现。
        db.prepare(`UPDATE im_outputs SET expose_ref=0 WHERE ${inactive} AND expose_ref=1`).run();
        db.prepare(`UPDATE im_inputs SET content=json_set(content,'$.privateAtReceipt',json('true'))
          WHERE state IN ('held','queued','working') AND action IN ('run','status') AND content IS NOT NULL`).run();
      }
      if (!pref.privacyMode) return;
      // Only notices which have never left the queue may be redacted and dispatched.
      db.prepare(`UPDATE im_outputs SET token=NULL,content=CASE WHEN
        (SELECT json_extract(rules,'$.locale') FROM im_bindings WHERE id=im_outputs.binding)='en' THEN ? ELSE ? END
        WHERE state='queued' AND action='approval' AND token IS NOT NULL`)
        .run(GENERIC_NOTICE.approval.en,GENERIC_NOTICE.approval.zh);
      db.prepare(`UPDATE im_outputs SET state='stale',content=NULL,token=NULL
        WHERE ${inactive} AND token IS NOT NULL`).run();
    });
    for (const {out,controller} of this.active.values()) {
      if ((out.expose_ref && (pref.privacyMode || !pref.enabled)) ||
          (out.action !== 'reply' && out.action !== 'status' && (disabled.includes(out.action) || (pref.privacyMode && out.token)))) {
        controller.abort();
      }
    }
  }

  /** Covers a decision in Ruddan, a provider withdrawal and a reply from another device. */
  resolved(itemId: string) {
    this.repo.db.prepare('DELETE FROM im_choices WHERE item=?').run(itemId);
    this.retire('approval:'+itemId,'question:'+itemId);
  }

  clearProgress(job: { input: string; thread: string }, outcome: JobOutcome | 'pending') {
    const keys=['ack:'+job.input];
    if (outcome!=='pending') keys.push('checkpoint:'+job.thread);
    if (outcome!=='pending' && outcome!=='unknown') keys.push('unconfirmed:'+job.thread);
    this.retire(...keys);
  }

  private retire(...keys: string[]) {
    this.repo.db.prepare(`UPDATE im_outputs SET state='stale',content=NULL,token=NULL
      WHERE dedupe IN (${keys.map(()=>'?').join(',')}) AND ${inactive}`).run(...keys);
    for (const {out,controller} of this.active.values()) if (keys.includes(out.dedupe)) controller.abort();
  }

  retry(edit: ImRevision,deliveryId: string) {
    const b = this.repo.current(edit);
    if (!b.enabled) throw new RpcError('conflict','本机器人已暂停。');
    // 旧页面可能一直开着，不能只靠重新打开列表才收回过期通知。
    this.repo.prune();
    const row = this.repo.db.prepare(`SELECT * FROM im_outputs WHERE id=? AND binding=? AND revision=?
      AND state IN ('failed','uncertain') AND content IS NOT NULL`).get(deliveryId,b.id,b.revision);
    if (!row || !this.valid(row as unknown as Output,b)) {
      if (row) this.repo.db.prepare("UPDATE im_outputs SET state='stale',content=NULL,token=NULL WHERE id=?").run(deliveryId);
      throw new RpcError('conflict','该消息无法再次投递。');
    }
    this.repo.db.prepare("UPDATE im_outputs SET state='queued' WHERE id=?").run(deliveryId);
    this.wake();
  }

  enqueue(rule: Rule, dest: Pick<Input,'chat'|'thread'>, key: string, action: Output['action'], text: string, token?: string) {
    const repo = this.repo;
    if (!repo.live(rule.id,rule.revision) || this.closed) return;
    const pref = repo.core.settings().notifications;
    const notice = action !== 'reply' && action !== 'status';
    if (notice && (!pref.enabled || !pref.kinds[action==='rateLimited'?'quota':action])) return;
    const expose = pref.enabled && !privateMode(repo,rule) && (action==='status' ? text!=='-' : !!dest.thread);
    if (notice && privateMode(repo,rule)) {
      text = GENERIC_NOTICE[action][rule.locale];
      token = undefined;
    }
    repo.db.prepare(`INSERT OR IGNORE INTO im_outputs(id,binding,revision,chat,thread,action,content,state,at,token,dedupe,expose_ref)
      VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(randomUUID(),rule.id,rule.revision,dest.chat,dest.thread,action,
        action==='status' && !expose ? '-' : text,repo.core.now(),token??null,key,Number(expose));
    // 所有通知只在外层事务完成后取出。
    queueMicrotask(()=>this.wake());
  }

  approval(rule: Rule, dest: Route, item: InboxItem) {
    const detail = card(item);
    const en = rule.locale === 'en';
    let token: string | undefined;
    const recipient = rule.platform==='wecom' ? dest.chat :
      rule.platform==='dingtalk' && dest.chat.startsWith('user:') ? dest.chat.slice(5) : undefined;
    const canReply = recipient===undefined ? rule.approverIds.length>0 : rule.approverIds.includes(recipient);
    // 隐私收件的任务没有公开编号。之后关闭隐私也不允许在聊天中另发这次任务的审批内容。
    if (detail && canReply && allowing(this.repo,rule,'approval') && taskRef(this.repo,rule,dest.chat,dest.thread)
        && choices(item,rule.driverId)) {
      token = randomBytes(16).toString('base64url');
      this.repo.db.prepare('INSERT INTO im_choices VALUES(?,?,?,?,?,?,?,NULL)')
        .run(token,rule.id,rule.revision,dest.chat,dest.thread,item.id,this.repo.core.now()+CARD_TTL);
    }
    const msg = token ? (en ? 'Approve once or reject' : '仅允许本次或拒绝') + '\n' + detail
      : (en ? 'Review this approval in Ruddan.' : '请到 Ruddan 核对这项审批。');
    this.enqueue(rule,dest,'approval:'+item.id,'approval',msg,token);
  }

  private valid(out: Output, b: Rule) {
    if (out.action === 'reply') return true;
    if (out.action === 'status') return out.dedupe.startsWith('check:') && out.at+CARD_TTL>this.repo.core.now();
    const pref = this.repo.core.settings().notifications;
    if (!pref.enabled || !pref.kinds[out.action==='rateLimited'?'quota':out.action]) return false;
    if (out.action==='failed' && out.dedupe.startsWith('checkpoint:')) {
      return !!out.thread && out.dedupe==='checkpoint:'+out.thread && !!this.repo.db.prepare(
        "SELECT 1 FROM im_jobs j JOIN pending_checkpoints c ON c.thread_id=j.thread AND c.turn_id='1' " +
        "WHERE j.active=1 AND j.binding=? AND j.revision=? AND j.chat=? AND j.thread=?"
      ).get(b.id,b.revision,out.chat,out.thread);
    }
    if (out.token) return !!pendingItem(this.repo,b,out.chat,out.token);
    if (out.action==='approval' || out.action==='question') {
      // Generic notices have no token, but their originating request can still be resolved.
      const key = out.action+':';
      if (!out.dedupe.startsWith(key) || out.at+CARD_TTL<=this.repo.core.now()) return false;
      const item = this.repo.core.store.getInboxItem(out.dedupe.slice(key.length));
      return !!item && item.threadId===out.thread && item.kind===out.action && item.resolvedAt===null &&
        !!this.repo.db.prepare('SELECT 1 FROM im_jobs WHERE active=1 AND binding=? AND revision=? AND chat=? AND thread=?')
          .get(b.id,b.revision,out.chat,out.thread);
    }
    return true;
  }

  private async send(out: Output,ctrl: AbortController): Promise<ImActivity['state']> {
    const b = this.repo.live(out.binding,out.revision);
    if (!b || !this.valid(out,b)) return 'stale';
    const route = deliveryRoute(out.chat,b.chatIds);
    if (!route) return 'stale';
    const config = this.repo.read(b);
    if (!config) return 'failed';
    const scope = this.tokenScopes.get(b.id) ?? {};
    this.tokenScopes.set(b.id,scope);
    const timer = setTimeout(()=>ctrl.abort(),12_000).unref();
    try {
      // 在获取平台令牌与实际发送之间再次核查撤销、隐私和请求状态。
      const notice = out.action !== 'reply' && out.action !== 'status';
      const hidden = privateMode(this.repo,b) || !this.repo.core.settings().notifications.enabled;
      const expose = !hidden && !!out.expose_ref;
      const readStatus = out.action==='status' && expose ? () => {
        if (ctrl.signal.aborted || !this.repo.live(out.binding,out.revision) || !this.valid(out,b)) return null;
        return statusText(this.repo,b,out.chat,out.dedupe.slice('check:'.length),out.content);
      } : undefined;
      let text: string | null = out.content;
      if (out.action==='status') {
        text = readStatus ? readStatus() : privateProgress(b.locale==='en');
        if (!text) return 'stale';
      } else if (expose && out.thread) {
        const ref = taskRef(this.repo,b,out.chat,out.thread);
        if (ref) text = '[' + ref + ']\n' + text;
      }
      const guarded: typeof fetch = (input,init) => {
        ctrl.signal.throwIfAborted();
        if (!this.repo.live(out.binding,out.revision) || !this.valid(out,b) ||
            ((notice || expose) && !hidden && privateMode(this.repo,b)) ||
            (expose && !this.repo.core.settings().notifications.enabled)) throw new Error('Delivery cancelled');
        return this.request(input,{...init,redirect:'error',signal:init?.signal ?? ctrl.signal});
      };
      await platformGateway().sendPlatform(config,{...route,text,readStatus,approvalId:out.token??undefined,locale:b.locale,
        approvalCards:b.approvalCards,
        privacy:notice && hidden,kind:out.action==='reply'||out.action==='status'?undefined:out.action},
        {fetch:guarded,signal:ctrl.signal,tokenScope:scope,deliveryId:out.id});
      return 'sent';
    } catch (error) {
      if (!this.repo.live(out.binding,out.revision) || !this.valid(out,b)) return 'stale';
      if (ctrl.signal.aborted) return 'uncertain';
      return deliveryOutcome(error);
    } finally { clearTimeout(timer); }
  }

  // Keep FIFO within a binding. A stalled provider must not delay unrelated approvals.
  wake() {
    while (!this.closed && this.active.size<MAX_ACTIVE) {
      const busy = [...this.active.keys()];
      const skip = busy.length ? ' AND binding NOT IN ('+busy.map(()=>'?').join(',')+')' : '';
      const out = this.repo.db.prepare(`UPDATE im_outputs SET state='working' WHERE rowid=(
        SELECT rowid FROM im_outputs WHERE state='queued'${skip} ORDER BY rowid LIMIT 1) RETURNING *`)
        .get(...busy) as unknown as Output | undefined;
      if (!out) return;
      const controller = new AbortController();
      const done = Promise.resolve().then(()=>this.send(out,controller)).then(state=>{
        const clear = Number(state==='sent'||state==='stale');
        this.repo.db.prepare(`UPDATE im_outputs SET state=?,content=CASE WHEN ? THEN NULL ELSE content END,
          token=CASE WHEN ? THEN NULL ELSE token END WHERE id=? AND state='working'`).run(state,clear,clear,out.id);
      }).catch(()=>console.error('[ruddan] 机器人回执保存失败')).finally(()=>{
        this.active.delete(out.binding);
        this.repo.changed();
        this.wake();
      });
      this.active.set(out.binding,{out,controller,done});
    }
  }
}
