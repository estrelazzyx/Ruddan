import { RpcError, type ImMethods } from '@marina/contracts';
import type { Command } from '@marina/im-gateway';
import { invalid, recordOf, textOf } from '../../params.ts';
import { revision, type Bindings, type Rule } from '../bindings.ts';
import { deliveryRoute } from '../topic.ts';
import { DAY, validRun } from './protocol.ts';

export class OfflineReview {
  private readonly repo:Bindings;
  private timer?:NodeJS.Timeout;
  constructor(repo:Bindings) { this.repo=repo; }

  close() { clearTimeout(this.timer); }

  scheduleExpiry() {
    this.close();
    const at=this.repo.db.prepare("SELECT min(at) AS at FROM im_inputs WHERE state='held'").get()?.at;
    if (typeof at!=='number') return;
    this.timer=setTimeout(()=>{
      try {
        if (this.repo.expireOffline()) this.repo.changed();
        this.scheduleExpiry();
      } catch { console.error('[ruddan] 请在本机核对离线收件记录。'); }
    },Math.max(1,at+DAY-this.repo.core.now())).unref();
  }

  private current(raw:unknown) {
    const rule=this.repo.current(revision(raw));
    const key=textOf(recordOf(raw),'inputId');
    const row=this.repo.db.prepare("SELECT * FROM im_inputs WHERE id=? AND binding=? AND revision=? " +
      "AND action='run' AND state='held' AND at>?").get(key,rule.id,rule.revision,this.repo.core.now()-DAY);
    if (!row || !this.repo.live(rule.id,rule.revision)) {
      throw new RpcError('conflict','任务已处理、已过期或不属于这个绑定，请刷新后核对。');
    }
    return {key,row,rule};
  }

  inspect(raw:unknown):ImMethods['im.inspectOffline']['result'] {
    const {row,rule}=this.current(raw);
    const actor=String(row.actor);
    const route=deliveryRoute(String(row.chat),rule.chatIds);
    const action=JSON.parse(String(row.content)) as Command;
    if (!rule.senderIds.includes(actor) || !route || !this.repo.bundle(rule)?.relay ||
      action.type!=='run' || !validRun(action.prompt)) throw new RpcError('conflict','派活权限或任务内容已失效。');
    return {prompt:action.prompt,actor,...route};
  }

  resolve(raw:unknown,onDiscard:(rule:Rule,inputId:string,chat:string)=>void) {
    const {key,row,rule}=this.current(raw);
    const decision=textOf(recordOf(raw),'decision');
    if (decision!=='start' && decision!=='discard') invalid('请选择启动或丢弃。');
    const start=decision==='start';
    if (start) {
      this.inspect(raw);
      const projects=this.repo.core.modules.projects;
      if (!projects.byRoot(rule.projectId) || projects.realPath(rule.projectId)!==rule.projectId) {
        throw new RpcError('conflict','原项目不可用，离线任务未启动。');
      }
      // 排在前面的任务即使尚未建好对话也占一个名额，避免确认成功后才以超限为由丢掉正文。
      const active=Number(this.repo.db.prepare(`SELECT
        (SELECT count(*) FROM im_jobs WHERE binding=? AND active=1) +
        (SELECT count(*) FROM im_inputs WHERE binding=? AND revision=? AND action='run'
          AND state IN ('queued','working') AND thread IS NULL) AS n`).get(rule.id,rule.id,rule.revision)?.n);
      if (active>=12) throw new RpcError('conflict','该机器人已达并发上限，请稍后核对。');
    }
    // 只有人工明确丢弃才给发起会话回执。与清除正文一起提交，避免另一窗口或重启留下两份结论。
    this.repo.core.store.db.transaction(()=>{
      const changed=this.repo.db.prepare("UPDATE im_inputs SET state=?,content=? WHERE id=? AND binding=? AND revision=? " +
        "AND state='held' AND at>?").run(start?'queued':'cancelled',start?row.content!:null,key,rule.id,rule.revision,this.repo.core.now()-DAY);
      if (!changed.changes) throw new RpcError('conflict','任务已变化，请刷新后核对。');
      if (!start && rule.senderIds.includes(String(row.actor)) && deliveryRoute(String(row.chat),rule.chatIds) &&
          this.repo.bundle(rule)?.relay) onDiscard(rule,key,String(row.chat));
    });
    this.repo.changed();
    this.scheduleExpiry();
    return start;
  }
}
