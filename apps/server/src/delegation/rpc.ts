import { METHOD_META, hasAllScopes, RpcError, type DelegationMethods, type ThreadSummary } from '@marina/contracts';
import type { AppContext, Connection } from '../rpc.ts';
import { linkPrefix, linkedProject, linkRequest, lookupRequest } from './link-params.ts';
import { invalid, optionalInt, optionalText, recordOf, textOf } from '../params.ts';

/** 只在完整会话的列表及详情中标出直接父级，不读取任务正文。 */
export function chatParents(ctx: AppContext, child?: string) {
  const relations = new Map<string, Pick<ThreadSummary, 'delegatedFrom' | 'taskNumber' | 'parentTitle' | 'delegationState' | 'childCount'>>();
  if (!ctx.orchestrator.delegation) return relations;
  const sql = "SELECT d.child,d.parent,t.title,json_extract(d.data,'$.taskNumber') AS taskNumber,json_extract(d.data,'$.task.state') AS state " +
    "FROM delegated_tasks d JOIN threads t ON t.id=d.parent WHERE d.child IS NOT NULL";
  const db = ctx.orchestrator.store.db.raw;
  const rows = child ? db.prepare(sql + ' AND (d.parent=? OR d.child=?)').all(child, child) : db.prepare(sql).all();
  for (const row of rows) {
    const id = String(row.child), parent = String(row.parent);
    const prior = relations.get(parent);
    relations.set(parent, { ...prior, childCount: (prior?.childCount ?? 0) + 1 });
    relations.set(id, { ...relations.get(id), delegatedFrom: parent,
      ...(typeof row.taskNumber === 'number' ? { taskNumber: row.taskNumber } : {}), parentTitle: String(row.title),
      delegationState: row.state as ThreadSummary['delegationState'] });
  }
  return relations;
}

function service(ctx: AppContext, conn: Connection) {
  if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能查看其他对话的委派关系。');
  if (!ctx.orchestrator.delegation) throw new RpcError('unsupported', '当前环境暂不支持委派。');
  return ctx.orchestrator.delegation;
}

function localCommand(input: ReturnType<typeof recordOf>) {
  const id = textOf(input, 'commandId');
  if (id.startsWith(linkPrefix)) invalid('请使用单独的操作编号。');
  return id;
}

function nonempty(text: string) {
  if (!text.trim()) invalid('请填写具体内容。');
  return text.trim();
}

type Handlers = {
  [M in keyof DelegationMethods]: (ctx: AppContext, conn: Connection, params: unknown) =>
    DelegationMethods[M]['result'] | Promise<DelegationMethods[M]['result']>;
};

export const delegationHandlers: Handlers = {
  'delegation.list': (ctx, conn, raw) => service(ctx, conn).list(
    textOf(recordOf(raw), 'threadId'), hasAllScopes(conn.scopes, METHOD_META['delegation.create'].scopes)),
  'delegation.link': async (ctx, conn, raw) => service(ctx, conn).link(linkRequest(ctx, raw)),
  'delegation.lookupLink': async (ctx, conn, raw) => service(ctx, conn).links.lookup(lookupRequest(ctx, conn, raw)),
  'delegation.create': async (ctx, conn, raw) => {
    const s = service(ctx, conn);
    const input = recordOf(raw);
    const threadId = textOf(input, 'threadId');
    const worktree = input.worktree ?? (input.linked === undefined &&
      ctx.orchestrator.store.getThread(threadId)?.workspace === 'worktree' ? 'parent' : 'root');
    if (worktree !== 'new' && worktree !== 'root' && worktree !== 'parent') invalid('请选择主对话目录、项目根或独立工作树。');
    if (Object.keys(input).some(k => !['threadId','title','prompt','driverId','model','effort','providerInstanceId','worktree','commandId','linked'].includes(k))) {
      invalid('委派仅允许指定任务、智能体和本机工作区。');
    }
    const commandId = textOf(input, 'commandId');
    return { task: await s.create({
      threadId, commandId, linked: linkedProject(ctx, conn, input, commandId), prompt: nonempty(textOf(input, 'prompt', 60_000)),
      title: optionalText(input, 'title', 200)?.trim(), driverId: textOf(input, 'driverId', 64), worktree,
      model: optionalText(input, 'model', 200), effort: optionalText(input, 'effort', 32),
      providerInstanceId: optionalText(input, 'providerInstanceId'),
    }) };
  },
  'delegation.control': async (ctx, conn, raw) => {
    const s = service(ctx, conn);
    const input = recordOf(raw);
    if (Object.keys(input).some(k => !['threadId','taskId','attemptId','action','exitCode','commandId'].includes(k))) {
      invalid('任务操作不能改选智能体、模型或推理强度。请新建委派。');
    }
    const action = input.action;
    if (action !== 'stop' && action !== 'reset' && action !== 'retry' && action !== 'confirmStopped' && action !== 'confirmRunning') {
      invalid('请指定要执行的任务操作。');
    }
    return { task: await s.control({
      threadId: textOf(input, 'threadId'), commandId: localCommand(input), taskId: textOf(input, 'taskId'),
      attemptId: textOf(input, 'attemptId'), action, exitCode: optionalInt(input, 'exitCode', -2147483648, 2147483647),
    }, { kind: 'human', deviceId: conn.sessionId ?? 'local' }) };
  },
  'delegation.message': async (ctx, conn, raw) => {
    const s = service(ctx, conn);
    const input = recordOf(raw);
    return { message: await s.message({
      threadId: textOf(input, 'threadId'), commandId: localCommand(input), taskId: textOf(input, 'taskId'),
      text: nonempty(textOf(input, 'text', 16_000)), attemptId: optionalText(input, 'attemptId'),
    }) };
  },
};
