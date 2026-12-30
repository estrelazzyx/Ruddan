import { randomBytes } from 'node:crypto';
import { RpcError, type ImMethods, type ReceiverCheck } from '@marina/contracts';
import { invalid, recordOf, textOf } from '../../params.ts';
import { relayConfig, revision, type Bindings } from '../bindings.ts';
import { CHECK_HEADER, checkHeader, verifyCheck, type ProbeTarget } from './probe.ts';
import type { ReceiverRoute } from './config.ts';

async function probe(request:typeof fetch,url:string,route:ReceiverRoute,signal:AbortSignal,target:ProbeTarget):Promise<ReceiverCheck> {
  const nonce=randomBytes(24).toString('base64url');
  let abort!:()=>void;
  const stop=new Promise<never>((_,reject)=>{abort=()=>reject(new Error('收件机检查中止'));});
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort',abort,{once:true});
    // 未验证的地址只收到新的随机挑战。不使用轮询凭据，不跟随重定向，不发送策略。
    const pending=request(url+(target==='poll'?'/api/im-receiver/':'/api/im/')+route.id,{
      method:target==='get'?'GET':'POST',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
      headers:{authorization:checkHeader(route.id,route.token,nonce,target)},signal,
    });
    const response=await Promise.race([stop,pending]);
    void response.body?.cancel().catch(()=>{});
    if (response.status===401 || response.status===403) return 'identity';
    if (response.status!==204 || response.redirected) return 'route';
    return verifyCheck(route,nonce,response.headers.get(CHECK_HEADER),Date.now(),target);
  } catch {
    return signal.aborted?'timeout':'unreachable';
  } finally { signal.removeEventListener('abort',abort); }
}

function busy(repo:Bindings,id:string) {
  // 保存绑定版本会撤销旧动作。向导不代用户丢弃正在执行、等待确认或尚可重试的工作。
  return !!repo.db.prepare(`SELECT 1 WHERE
    EXISTS(SELECT 1 FROM im_jobs WHERE binding=? AND active=1) OR
    EXISTS(SELECT 1 FROM im_inputs WHERE binding=? AND state IN ('queued','working','held')) OR
    EXISTS(SELECT 1 FROM im_outputs WHERE binding=? AND
      (state IN ('queued','working') OR (state IN ('failed','uncertain') AND content IS NOT NULL)))`).get(id,id,id);
}

/** 接入时只替换接收方式。项目、账号、审批人和隐私设置均从当前本机版本读取。 */
export async function setupReceiver(repo:Bindings,request:typeof fetch,raw:unknown,closing:AbortSignal,
  save:(input:ImMethods['im.save']['params'])=>void):Promise<{status:ReceiverCheck}> {
  const p=recordOf(raw);
  if (p.action!=='check' && p.action!=='connect') invalid('请选择检查或确认接入。');
  const edit=revision(raw);
  const current=repo.current(edit);
  const bundle=repo.bundle(current);
  if (!bundle || !repo.live(current.id,current.revision)) throw new RpcError('conflict','请先启用机器人并核对平台凭据。');
  const connect=p.action==='connect';
  const commandId=connect ? textOf(p,'commandId') : undefined;
  // 已用收件机的机器人只核对已保存的来源。更换来源必须通过原有编辑与撤销确认。
  if (bundle.relay && (connect || p.relay!==undefined)) invalid('该机器人已连接收件机。');
  const relay=bundle.relay??relayConfig(p.relay);
  repo.independentToken(edit.id,relay.token,bundle.config);
  if (connect && busy(repo,edit.id)) return {status:'busy'};
  const deadline=AbortSignal.any([closing,AbortSignal.timeout(5000)]);
  const route={id:edit.id,token:relay.token,credentials:bundle.config};
  let status=await probe(request,relay.url,route,deadline,'poll');
  for (const target of ['post','get'] as const) {
    if (status!=='ready' || (target==='get' && current.platform!=='wecom')) break;
    const result=await probe(request,relay.url,route,deadline,target);
    if (result!=='ready') status=target==='get'?'callbackGet':'callback';
  }
  if (closing.aborted) throw new RpcError('conflict','主机已停止，请重新核对连接。');
  const again=repo.current(edit);
  if (status!=='ready') return {status};
  const latest=repo.bundle(again);
  if (!latest || JSON.stringify(latest)!==JSON.stringify(bundle)) return {status:'credentials'};
  if (!bundle.relay && busy(repo,edit.id)) return {status:'busy'};
  if (!connect) return {status};
  const {id:_id,keyfile:_keyfile,revision:_revision,...binding}=again;
  save({edit,binding,relay,commandId:commandId!});
  return {status:'saved'};
}
