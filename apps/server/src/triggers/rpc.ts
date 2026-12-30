import { RpcError, type TriggerMethods } from '@marina/contracts';
import type { AppContext, Connection } from '../rpc.ts';
import { checked } from './params.ts';

function local(ctx: AppContext, conn: Connection) {
  if (conn.sessionId !== undefined || conn.transport || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '请在主机本机设置定时任务和 Webhook。');
  }
  return ctx.triggers;
}

type Handlers = {
  [K in keyof TriggerMethods]: (ctx: AppContext, conn: Connection, params: unknown) => TriggerMethods[K]['result'] | Promise<TriggerMethods[K]['result']>;
};

export const triggerHandlers: Handlers = {
  'trigger.list': (ctx, conn, raw) => {
    const service = local(ctx, conn);
    checked(raw, []);
    return service.repo.list('http://127.0.0.1:' + ctx.getStatus().port);
  },
  'trigger.preview': (ctx, conn, raw) => ({ times: local(ctx, conn).preview(raw) }),
  'trigger.save': (ctx, conn, raw) => ({ trigger: local(ctx, conn).save(raw) }),
  'trigger.setEnabled': (ctx, conn, raw) => ({ trigger: local(ctx, conn).setEnabled(raw) }),
  'trigger.decide': async (ctx, conn, raw) => {
    await local(ctx, conn).decide(raw, { kind: 'human', deviceId: 'local' });
    return {};
  },
  'trigger.remove': (ctx, conn, raw) => { local(ctx, conn).remove(raw); return {}; },
};
