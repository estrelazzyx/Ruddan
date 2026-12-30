import { randomBytes } from 'node:crypto';
import { RpcError, type ImMethods, type ReceiverCheck } from '@marina/contracts';
import { invalid, recordOf, textOf } from '../../params.ts';
import { credentials, relayConfig, revision, type Bindings, type Rule } from '../bindings.ts';
import { CHECK_HEADER, checkHeader, verifyCheck, type ProbeTarget } from './probe.ts';
import type { ReceiverRoute } from './config.ts';
import type { RelayLink } from './protocol.ts';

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

async function checkRoutes(request:typeof fetch,link:RelayLink,id:string,config:ReceiverRoute['credentials'],
    signal:AbortSignal):Promise<ReceiverCheck> {
  const route={id,token:link.token,credentials:config};
  const result=await probe(request,link.url,route,signal,'poll');
  if (result!=='ready') return result;
  for (const target of ['post','get'] as const) {
    if (target==='get' && config.platform!=='wecom') break;
    if (await probe(request,link.url,route,signal,target)!=='ready') return target==='get'?'callbackGet':'callback';
  }
  return 'ready';
}

/** 手工编辑也要先核对新地址。原机已停用时允许管理员在确认旧回调已关闭后修复连接。 */
export async function saveWithReceiverCheck<T>(repo:Bindings,request:typeof fetch,raw:unknown,closing:AbortSignal,save:()=>T) {
  const p=recordOf(raw);
  if (!p.edit || !p.relay || recordOf(p.binding).enabled!==true) return save();
  const edit=revision(p.edit);
  const original=repo.live(edit.id,edit.expectedRevision);
  // 初次登记可能尚无已运行的收件机。重复提交和旧窗口仍交给原保存逻辑核对。
  const saved=original && repo.bundle(original);
  if (!original || !saved?.relay) return save();
  const next=relayConfig(p.relay);
  if (next.url===saved.relay.url && next.token===saved.relay.token) return save();
  const config=p.credentials===undefined ? saved.config : credentials(original.platform,p.credentials);
  repo.independentToken(edit.id,next.token,saved.config,config);
  const checkWork=()=>{
    if (busy(repo,edit.id)) invalid('请处理待核对的任务与通知，等当前任务结束后再更换收件机。');
  };
  checkWork();
  const result=await checkRoutes(request,next,edit.id,config,AbortSignal.any([closing,AbortSignal.timeout(5000)]));
  if (closing.aborted) throw new RpcError('conflict','主机已停止，请重新核对连接。');
  const current=repo.find(edit.id);
  // 另一个窗口可能已提交同一命令。让 save 按命令、请求和当前版本返回原回执或拒绝过期写入。
  if (current?.revision!==edit.expectedRevision) return save();
  if (result!=='ready') invalid('新收件机未通过检查。请核对新机的地址、令牌、平台资料和转发规则。原配置未更改。');
  if (JSON.stringify(repo.bundle(current))!==JSON.stringify(saved)) throw new RpcError('conflict','配置已变化，请刷新后重试。');
  checkWork();
  return save();
}

/** 接入时只替换接收方式。项目、账号、审批人和隐私设置均从当前本机版本读取。 */
export async function setupReceiver(repo:Bindings,request:typeof fetch,raw:unknown,closing:AbortSignal,
  save:(input:ImMethods['im.save']['params'])=>void,drained:(rule:Rule)=>boolean):Promise<{status:ReceiverCheck}> {
  const p=recordOf(raw);
  const moving=p.action==='checkMove' || p.action==='move';
  if (!moving && p.action!=='check' && p.action!=='connect') invalid('请选择检查或确认接入。');
  const edit=revision(raw);
  const current=repo.current(edit);
  const bundle=repo.bundle(current);
  if (!bundle || !repo.live(current.id,current.revision)) throw new RpcError('conflict','请先启用机器人并核对平台凭据。');
  const connect=p.action==='connect' || p.action==='move';
  const commandId=connect ? textOf(p,'commandId') : undefined;
  // 沿用原检查入口时禁止传入替代地址。新机始终使用单独的接入码。
  if (moving && !bundle.relay) invalid('请先接入收件机。');
  if (!moving && bundle.relay && (connect || p.relay!==undefined)) invalid('该机器人已连接收件机。');
  const relay=!moving && bundle.relay ? bundle.relay : relayConfig(p.relay);
  if (moving && (relay.url===bundle.relay?.url || relay.token===bundle.relay?.token)) return {status:'useNewCode'};
  repo.independentToken(edit.id,relay.token,bundle.config);
  if ((connect || moving) && busy(repo,edit.id)) return {status:'busy'};
  const deadline=AbortSignal.any([closing,AbortSignal.timeout(5000)]);
  const status=await checkRoutes(request,relay,edit.id,bundle.config,deadline);
  let unreachable=false;
  if (moving && bundle.relay && status==='ready') {
    const old={id:edit.id,token:bundle.relay.token,credentials:bundle.config};
    unreachable=await probe(request,bundle.relay.url,old,deadline,'poll')!=='ready';
  }
  if (closing.aborted) throw new RpcError('conflict','主机已停止，请重新核对连接。');
  const again=repo.current(edit);
  if (status!=='ready') return {status};
  const latest=repo.bundle(again);
  if (!latest || JSON.stringify(latest)!==JSON.stringify(bundle)) return {status:'credentials'};
  if ((moving || !bundle.relay) && busy(repo,edit.id)) return {status:'busy'};
  // 原机不可达时，只有在平台独立停用旧回调并明确接受旧队列不迁移，才允许接替。
  // 原机已恢复时必须等它读空，不能使用先前的停机确认跨过原机上仍有的工作。
  if (unreachable && !(p.action==='move' && p.sourceDisabled===true)) return {status:'sourceUnavailable'};
  if (moving && !unreachable && !drained(again)) return {status:'syncing'};
  if (!connect) return {status};
  const {id:_id,keyfile:_keyfile,revision:_revision,...binding}=again;
  save({edit,binding,relay,commandId:commandId!});
  return {status:'saved'};
}
