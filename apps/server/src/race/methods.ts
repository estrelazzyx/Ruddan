import { RpcError, type RaceMethods, type RpcParams, type RpcResult } from '@marina/contracts';
import type { AppContext, Connection } from '../rpc.ts';

const closing = new WeakSet<AppContext>();
const running = new WeakMap<AppContext, Set<Promise<unknown>>>();

export function requireRaceHost(ctx: AppContext) {
  if (closing.has(ctx)) throw new RpcError('unavailable', '主机正在关闭，重新连接后请核对竞速记录。');
}

/** 先停止接收，等已经发起的 Git 操作和发布记录写回结束，再关闭主机数据库。 */
export async function closeRaces(ctx: AppContext) {
  closing.add(ctx);
  await Promise.allSettled(running.get(ctx) ?? []);
}

function defer<M extends keyof RaceMethods>(method: M) {
  return async (ctx: AppContext, conn: Connection, params: RpcParams<M>): Promise<RpcResult<M>> => {
    requireRaceHost(ctx);
    const active = running.get(ctx) ?? new Set<Promise<unknown>>();
    running.set(ctx, active);
    const job = import('./rpc.ts').then(({ raceHandlers }) => {
      requireRaceHost(ctx);
      return raceHandlers[method](ctx, conn, params);
    });
    active.add(job);
    try { return await job; }
    finally { active.delete(job); }
  };
}

export const deferredRaces = {
  'race.list': defer('race.list'),
  'race.create': defer('race.create'),
  'race.compare': defer('race.compare'),
  'race.publishPlan': defer('race.publishPlan'),
  'race.publish': defer('race.publish'),
  'race.cancelPublish': defer('race.cancelPublish'),
};
