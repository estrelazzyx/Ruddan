import { RpcError, type ImMethods } from '@marina/contracts';
import { recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { revision } from './params.ts';

function local(ctx:AppContext, conn:Connection) {
  if (conn.sessionId!==undefined || conn.transport || conn.restrictToThread!==undefined) {
    throw new RpcError('permission_denied','请在主机本机管理聊天机器人。');
  }
  return ctx.bots;
}
type Handlers = {
  [K in keyof ImMethods]:(ctx:AppContext, conn:Connection, params:unknown)=>ImMethods[K]['result']|Promise<ImMethods[K]['result']>;
};
export const botHandlers: Handlers = {
  'im.diagnose':(ctx,conn,raw)=>local(ctx,conn).diagnostics.check(raw),
  'im.list':(ctx,conn)=>{
    const bots = local(ctx,conn);
    return bots.repo.list('http://127.0.0.1:'+ctx.getStatus().port);
  },
  'im.save':async(ctx,conn,raw)=>({binding:await local(ctx,conn).save(raw)}),
  'im.remove':(ctx,conn,raw)=>{ local(ctx,conn).remove(raw); return {}; },
  'im.inspectOffline':(ctx,conn,raw)=>local(ctx,conn).offline.inspect(raw),
  'im.resolveOffline':(ctx,conn,raw)=>{ local(ctx,conn).resolveOffline(raw); return {}; },
  'im.setupReceiver':(ctx,conn,raw)=>local(ctx,conn).setupReceiver(raw),
  'im.retry':(ctx,conn,raw)=>{
    local(ctx,conn).outbox.retry(revision(raw),textOf(recordOf(raw),'deliveryId'));
    return {};
  },
};
