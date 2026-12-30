import { sendPlatform, type PlatformEvent } from '@marina/im-gateway';
import type { ReceiverRoute } from './config.ts';
import type { Policy } from './protocol.ts';

export type Feedback = 'waiting'|'syncing'|'approval'|'unknown'|'busy'|'cancelled'|'locked'|'help'|'status';

export function feedback(reason:Feedback,policy:Policy,count:number,key:string,options:string[]) {
  const en=policy.locale==='en';
  const isPrivate=policy.private;
  switch (reason) {
    case 'waiting': {
      const line=en?'This host is offline. Task queued. The host owner must review it within 24 hours.':
        '该环境离线，任务已排队。请在 24 小时内回到主机核对，确认后才会启动。';
      if (isPrivate) return line;
      const cancel=en?'To withdraw before sync, send ruddan cancel '+key:'同步前可撤回，发送 ruddan cancel '+key;
      const other=options.length ? (en?'\nOther connected bots: ':'\n可选的在线机器人：')+options.join(' / ')+
        (en?'. Wait for cancellation before sending again.':'。请等撤回成功后再到对应机器人派活。'):'';
      return line+'\n'+cancel+other;
    }
    case 'syncing': return en?'Handoff has started. Check the original host before sending another task.':
      '任务已开始同步，请先回到原主机核对，不要重复派活。';
    case 'status': return en?'Host offline. Check Ruddan after reconnecting.'+(isPrivate?'':' Tasks here awaiting handoff: '+count):
      '该环境离线，恢复后请在 Ruddan 核对。'+(isPrivate?'':'此会话中你仍有 '+count+' 项等待同步。');
    case 'approval':return en?'Host offline. This decision was not queued. Review it in Ruddan when online.':
      '该环境离线，这次审批未生效、未排队。请在主机恢复后到 Ruddan 核对。';
    case 'unknown':return en?'The host did not confirm receipt. Check Ruddan before retrying.':
      '暂未收到主机回执，请先到 Ruddan 核对，再决定是否重试。';
    case 'cancelled':return en?'Withdrawn before delivery. No task was started.':'已在同步前撤回，没有启动任务。';
    case 'locked':return en?'Could not confirm withdrawal. Check the original host before resending.':
      '无法确认撤回。请先到原主机核对，不要重复派活。';
    case 'busy':return en?'The offline queue is full. This task was not queued.':'离线队列已满，本次任务未排队。';
    case 'help':return en?'Host offline. Use ruddan run followed by a task or ruddan status.':
      '该环境离线。发送 ruddan run 加任务说明排队，用 ruddan status 查询。';
  }
}

/** 补充回执不含原文。平台叫停或投递不确定都不能触发第二次派活。 */
export class Replies {
  private readonly pending=new Set<Promise<void>>();
  private readonly controller = new AbortController();
  private readonly fetcher:typeof fetch;
  constructor(request:typeof fetch) { this.fetcher=request; }
  send(route:ReceiverRoute,event:Pick<PlatformEvent,'chatId'|'topicId'>,key:string,read:()=>string|null,ready?:Promise<void>) {
    // 首次发送和换取平台凭证后都取当前允许的文本。撤销、过期或明确取消不会重试。
    const {signal}=this.controller;
    let skipped=false;
    const readStatus=()=>{
      if (signal.aborted || skipped) return null;
      try {
        const text=read();
        if (!text) skipped=true;
        return text;
      } catch {
        skipped=true;
        console.error('[ruddan] 无法核对当前收件权限，已取消此提示。');
        return null;
      }
    };
    const send=async()=>{
      if (ready) await ready;
      const text=readStatus();
      if (!text) return;
      return sendPlatform(route.credentials,{chatId:event.chatId,topicId:event.topicId,text,readStatus},{
        fetch:this.fetcher,signal,deliveryId:key,tokenScope:route,
      });
    };
    const done=send().catch(()=>{
      if (!skipped && !signal.aborted) console.error('[ruddan] 自托管收件提示未确认送达，请核对连接器和平台权限。');
    }).finally(()=>this.pending.delete(done));
    this.pending.add(done);
    return done;
  }
  async close() {
    // 允许已落盘、正在返回的提示先完成。停机不会无限等待平台网络。
    const stop=setTimeout(()=>this.controller.abort(),250);
    try { await Promise.allSettled([...this.pending]); }
    finally { clearTimeout(stop);this.controller.abort(); }
  }
}
