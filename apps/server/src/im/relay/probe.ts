import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ReceiverRoute } from './config.ts';
import { installation } from './protocol.ts';

// 只读核对和长轮询分开，不能凭检查请求注册策略、领取消息、挤掉已有连接或确认回执。
export const CHECK_SCHEME='Ruddan-Check ';
export const CHECK_HEADER='x-ruddan-receiver-check';
export type ProbeTarget='poll'|'post'|'get';

function proof(token:string,fields:(string|number)[]) {
  return createHmac('sha256',token).update(JSON.stringify(['ruddan-receiver-check-v1',...fields])).digest('hex');
}
function equal(a:string,b:string) {
  const left=Buffer.from(a),right=Buffer.from(b);
  return left.length===right.length && timingSafeEqual(left,right);
}
export function checkHeader(id:string,token:string,nonce:string,target:ProbeTarget='poll') {
  return CHECK_SCHEME+nonce+'.'+proof(token,['request',id,target,nonce]);
}
function fields(r:ReceiverRoute,nonce:string,at:number) {
  return installation(r.token,r.credentials,'check:'+r.id+':'+nonce+':'+at);
}
export function answerCheck(route:ReceiverRoute|undefined,input:string,now:number,target:ProbeTarget='poll') {
  if (!route || (target==='get' && route.credentials.platform!=='wecom')) return;
  const nonce=input.slice(CHECK_SCHEME.length).split('.')[0]!;
  const {id,token}=route;
  if (!/^[a-zA-Z0-9_-]{32}$/.test(nonce) || !equal(input,checkHeader(id,token,nonce,target))) return;
  const config=fields(route,nonce,now);
  return [now,config,proof(token,['response',id,target,nonce,now,config])].join('.');
}
export function verifyCheck(route:ReceiverRoute,nonce:string,header:string|null,now:number,target:ProbeTarget='poll') {
  const parsed=/^(\d{1,15})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(header??'');
  if (!parsed) return 'route';
  const at=Number(parsed[1]);
  const config=parsed[2]!;
  const expected=proof(route.token,['response',route.id,target,nonce,at,config]);
  if (!equal(parsed[3]!,expected)) return 'route';
  if (Math.abs(at-now)>30_000) return 'clock';
  return equal(config,fields(route,nonce,at))?'ready':'credentials';
}
