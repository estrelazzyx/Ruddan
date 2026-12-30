import { hasAllScopes, METHOD_META, RpcError, type RaceMethods } from '@marina/contracts';
import { recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { Runs, only } from './runs.ts';
import { getComparison, inspector } from './compare.ts';
import { cancelWinner, planWinner, publishWinner } from './publish.ts';

type Handlers = {
  [M in keyof RaceMethods]: (ctx: AppContext, conn: Connection, input: unknown) =>
    RaceMethods[M]['result'] | Promise<RaceMethods[M]['result']>;
};

function local(conn: Connection) {
  return conn.transport === undefined && conn.sessionId === undefined && conn.restrictToThread === undefined;
}

function access(ctx: AppContext, conn: Connection, input: unknown, publishing = false) {
  if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能访问竞速。');
  if (publishing && !local(conn)) throw new RpcError('permission_denied', '只能在本机确认发布胜出方案。');
  return new Runs(ctx, textOf(recordOf(input), 'threadId'));
}

export const raceHandlers: Handlers = {
  'race.list': (ctx, conn, raw) => access(ctx, conn, only(raw, ['threadId']))
    .list(hasAllScopes(conn.scopes, METHOD_META['race.create'].scopes)),
  'race.create': (ctx, conn, raw) => ({ race: access(ctx, conn, raw).create(raw, local(conn)) }),
  'race.compare': (ctx, conn, raw) => {
    const run = access(ctx, conn, raw);
    return getComparison(run, textOf(only(raw, ['threadId', 'raceId']), 'raceId'), local(conn));
  },
  'race.publishPlan': (ctx, conn, raw) => {
    const runs = access(ctx, conn, raw, true);
    return planWinner(ctx, conn, raw, inspector(runs, textOf(recordOf(raw), 'raceId')));
  },
  'race.cancelPublish': (ctx, conn, raw) => {
    access(ctx, conn, raw, true);
    return cancelWinner(ctx, conn, raw);
  },
  'race.publish': async (ctx, conn, raw) => {
    const runs = access(ctx, conn, raw, true);
    const id = textOf(recordOf(raw), 'raceId');
    const result = await publishWinner(ctx, conn, raw, inspector(runs, id),
      pub => runs.save(id, pub, pub.remoteState === 'uncertain'));
    runs.notifyIfUnconfirmed(result);
    return { race: runs.get(id).summary };
  },
};
