import { RpcError, type LinkConclusion, type LinkRequest, type RpcParams } from '@marina/contracts';
import { invalid, recordOf, textOf, type Params } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';

export const linkPrefix = 'rd-linked-';
const identifier = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function fields(p: Params, names: string[]) {
  if (Object.keys(p).some(key => !names.includes(key))) invalid('关联任务不接受额外字段。');
}

function key(p: Params, name: string, format: RegExp) {
  const value = textOf(p, name);
  if (!format.test(value)) invalid('无效的关联标识。');
  return value;
}

function conclusion(value: unknown): LinkConclusion {
  const p = recordOf(value);
  const state = p.state;
  if (state === 'withdrawn') { fields(p, ['state']); return { state }; }
  if (state !== 'completed' && state !== 'failed' && state !== 'stopped') invalid('需要人工核对已结束的尝试。');
  fields(p, ['state', 'taskId', 'attemptId']);
  const taskId = key(p, 'taskId', /^task-[a-f0-9]{16}$/);
  if (p.attemptId !== taskId + ':1') invalid('只能核对本次委派的原始尝试。');
  return { state, taskId, attemptId: p.attemptId };
}

export function linkRequest(ctx: AppContext, raw: unknown): LinkRequest {
  const p = recordOf(raw);
  const action = p.action;
  const base = { id: key(p, 'id', identifier), threadId: textOf(p, 'threadId') };
  const names = ['id','threadId','action'];
  if (action === 'reserve') {
    fields(p, [...names, 'environmentId','targetThreadId']);
    const environmentId = key(p, 'environmentId', uuid);
    if (environmentId === ctx.getStatus().environmentId) invalid('请选择其他已配对环境。');
    return { ...base, action, environmentId, targetThreadId: key(p, 'targetThreadId', uuid) };
  }
  if (action === 'stop') { fields(p, names); return { ...base, action }; }
  if (action !== 'confirm' || (p.expected !== 'unverified' && p.expected !== 'stopRequested')) invalid('需要核对当前关联状态。');
  fields(p, [...names, 'expected', 'conclusion']);
  return { ...base, action, expected: p.expected, conclusion: conclusion(p.conclusion) };
}

function paired(ctx: AppContext, conn: Connection, p: Params) {
  if (!conn.sessionId || conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '请通过已配对的控制设备操作。');
  const environmentId = key(p, 'environmentId', uuid);
  if (environmentId !== ctx.getStatus().environmentId) throw new RpcError('conflict', '环境已变化，请重新核对。');
  return environmentId;
}

export function lookupRequest(ctx: AppContext, conn: Connection, raw: unknown): RpcParams<'delegation.lookupLink'> {
  const p = recordOf(raw);
  fields(p, ['threadId','id','environmentId','action']);
  if (p.action !== 'check' && p.action !== 'withdraw') invalid('只能查询或撤回未送达的委派。');
  return { threadId: key(p, 'threadId', uuid), action: p.action, id: key(p, 'id', identifier), environmentId: paired(ctx, conn, p) };
}

export function linkedProject(ctx: AppContext, conn: Connection, p: Params, commandId: string) {
  if (!commandId.startsWith(linkPrefix) && p.linked === undefined) return;
  if (!commandId.startsWith(linkPrefix) || !identifier.test(commandId.slice(linkPrefix.length))) invalid('无法识别本次关联。');
  const chosen = recordOf(p.linked);
  fields(chosen, ['environmentId','projectId']);
  return { environmentId: paired(ctx, conn, chosen), projectId: textOf(chosen, 'projectId', 4096) };
}
