import type { PullRequest } from '@marina/contracts';
import type { AppContext } from './rpc.ts';

export function linkedPr(ctx: AppContext, id: string): PullRequest | null {
  const row = ctx.orchestrator.store.db.raw.prepare('SELECT pr FROM thread_pr WHERE thread_id=?').get(id);
  return row ? JSON.parse(String(row.pr)) as PullRequest : null;
}
