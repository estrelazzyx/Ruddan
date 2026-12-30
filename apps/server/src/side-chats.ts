import { createHash } from 'node:crypto';
import { hasAllScopes, PERMISSION_MODES, RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { agentSpec, requireLiveThread } from './managed.ts';
import { invalid, optionalText, recordOf, textOf } from './params.ts';
import type { AppContext, Connection } from './rpc.ts';

type Method = 'thread.sideChats' | 'thread.createSide';
type Handlers = { [M in Method]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>> };

function allowed(ctx: AppContext, conn: Connection, chooseAgent = false) {
  const scopes = conn.sessionId === undefined ? conn.scopes : ctx.auth.isSessionValid(conn.sessionId)
    ? ctx.auth.listSessions().find(s => s.id === conn.sessionId && !s.revokedAt && s.kind !== 'guest')?.scopes : null;
  return !!scopes && (!chooseAgent || hasAllScopes(scopes,['provider:read'])) &&
    hasAllScopes(scopes, ['thread:read', 'thread:write', 'terminal:operate']);
}

function parentOf(ctx: AppContext, id: string) {
  const core = ctx.orchestrator;
  const parent = core.getThread(id);
  if (!parent) throw new RpcError('not_found', '找不到主对话。');
  if (parent.sideOf) throw new RpcError('conflict', '请从主对话打开侧边聊天。');
  return parent;
}

function ordinary(ctx: AppContext, id: string) {
  return !ctx.orchestrator.store.db.raw.prepare('SELECT 1 FROM managed_agents WHERE thread=?').get(id);
}

function sideAgent(params: unknown) {
  const target = recordOf(params);
  if (Object.keys(target).some(k => !['driverId', 'instanceId', 'model', 'effort'].includes(k))) {
    invalid('请选择主机上已配置的智能体和账号。');
  }
  return {
    driverId: textOf(target, 'driverId'),
    providerInstanceId: target.instanceId === null ? undefined : textOf(target, 'instanceId'),
    model: target.model === null ? undefined : textOf(target, 'model', 200),
    effort: optionalText(target, 'effort', 32),
  };
}

export const sideHandlers: Handlers = {
  'thread.sideChats': (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客只能访问分享的对话。');
    const id = textOf(recordOf(params), 'threadId');
    const parent = parentOf(ctx, id);
    const canCreate = allowed(ctx, conn) && !parent.isArchived && ordinary(ctx, id) &&
      parent.provider.capabilities.output === 'structured' && (parent.workspace !== 'worktree' || !!parent.branch);
    return { threads: ctx.orchestrator.listThreads().filter(item => item.sideOf === id)
      .sort((a, b) => b.updatedAt - a.updatedAt), canCreate, canChooseMode: canCreate, canChooseAgent: canCreate && allowed(ctx,conn,true) };
  },
  'thread.createSide': async (ctx, conn, params) => {
    if (conn.restrictToThread !== undefined || !allowed(ctx, conn)) throw new RpcError('permission_denied', '此设备不可创建侧边聊天。');
    const input = recordOf(params);
    if (Object.keys(input).some(key => !['threadId','commandId','title','driverId','instanceId','model','effort','mode','confirmFullAccess','agent'].includes(key))) {
      invalid('侧边聊天沿用主对话的项目和目录。');
    }
    const id = textOf(input, 'threadId');
    const mode = params.mode === undefined ? 'supervised' : params.mode;
    if (!PERMISSION_MODES.includes(mode)) invalid('请选择可用的侧聊权限。');
    if (mode === 'fullAccess' ? params.confirmFullAccess !== true : params.confirmFullAccess !== undefined) {
      invalid('完全访问需在这个侧边聊天中单独确认。');
    }
    const title = textOf(input, 'title', 160);
    const retry = textOf(input, 'commandId');
    const commandId = 'rd-side-' + createHash('sha256').update(JSON.stringify([id, conn.sessionId ?? null, retry])).digest('hex');
    const core = ctx.orchestrator;
    const verify = () => {
      if (!allowed(ctx, conn, params.agent !== undefined) || !ordinary(ctx, id)) throw new RpcError('permission_denied', '只能从有操作权限的普通对话发起侧聊。');
      requireLiveThread(core, id);
      const parent = parentOf(ctx, id);
      if (parent.driverId !== params.driverId || parent.provider.instanceId !== params.instanceId ||
          parent.model !== params.model || (parent.effort ?? null) !== params.effort) {
        throw new RpcError('conflict', '主对话的模型或账号已改变，请确认后重试。');
      }
      return parent;
    };
    const parent = verify();
    const choice = params.agent === undefined ? {
      driverId: parent.driverId, providerInstanceId: parent.provider.instanceId ?? undefined,
      model: parent.model ?? undefined, effort: parent.effort,
    } : sideAgent(params.agent);
    const launch = agentSpec(core, choice);
    const modes = core.capabilities(choice.driverId)!.permissionModes;
    if (modes.length ? !modes.includes(mode) : mode !== 'supervised') invalid('侧聊智能体不支持所选权限。');
    const receipt = await core.execute({
      type: 'thread.create', title, commandId, ...launch, mode,
      ...(parent.workspace === 'root' && parent.projectId ? { projectRoot: parent.cwd } : { cwd: parent.cwd }),
      worktree: 'root',
    }, { bindNewThread: child => {
      const current = verify();
      if (current.cwd !== parent.cwd) throw new RpcError('conflict', '主对话的目录已更改。');
      core.store.db.raw.prepare('INSERT INTO side_chats(id,parent) VALUES(?,?)').run(child, id);
    } });
    if (!receipt.ok) throw new RpcError(receipt.error.code, receipt.error.message, receipt.error.data);
    const thread = receipt.threadId && core.getThread(receipt.threadId);
    if (!thread || thread.sideOf !== id || thread.isArchived) throw new RpcError('conflict', '侧边聊天已变更，请刷新。');
    // 重试可找回已创建的侧聊。若另一端已更换智能体，绝不能把仍在编辑的文字交给不同身份。
    if (thread.driverId !== choice.driverId || thread.provider.instanceId !== (choice.providerInstanceId ?? null) ||
        thread.model !== (choice.model ?? null) || thread.effort !== choice.effort) {
      throw new RpcError('conflict', '侧聊模型或账号已变化，请选择对应的聊天后再发送。');
    }
    if (thread.mode !== mode) throw new RpcError('conflict', '侧边聊天权限已变化，请重新选择对应的聊天。');
    return { thread, warning: receipt.warning };
  },
};
