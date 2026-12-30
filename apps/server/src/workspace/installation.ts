import { createHash } from 'node:crypto';
import { RpcError, type RpcParams, type WorktreeInstallation } from '@marina/contracts';
import { recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { checkoutKey } from './checkout.ts';
import { revokeProjectCommand } from './config.ts';
import { canonicalProjectRoot } from './project-root.ts';

export function localCommandAccess(conn: Connection): void {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '只有本机可以查看和管理项目命令');
  }
}

/** 只返回本次核对所需的数据，不返回安装日志或其他线程的批准。 */
export function installInfo(ctx: AppContext, conn: Connection, params: RpcParams<'workspace.installInfo'>): WorktreeInstallation {
  localCommandAccess(conn);
  return inspectInstallation(ctx.orchestrator, textOf(recordOf(params), 'threadId'));
}

export function inspectInstallation(core: AppContext['orchestrator'], threadId: string): WorktreeInstallation {
  const workspace = core.modules.workspace;
  const thread = core.store.getThread(threadId);
  const record = workspace.getWorktree(threadId);
  if (!thread || !record) throw new RpcError('not_found', '找不到此线程的工作树');
  const { projectRoot, path: cwd, installStatus } = record;
  if (thread.isArchived || (record.threadId === threadId && record.archivedAt !== null) || thread.workspace !== 'worktree' ||
      thread.projectId !== projectRoot || thread.cwd !== cwd) {
    throw new RpcError('conflict', '工作树已归档或已更换，请刷新线程');
  }
  const base = { threadId, projectRoot, cwd, command: null, approved: false, version: '' };
  if (!record.checkoutKey || checkoutKey(cwd) !== record.checkoutKey || canonicalProjectRoot(projectRoot) !== projectRoot) {
    return { ...base, state: 'unavailable', problem: 'directory' };
  }
  if (record.threadId !== threadId || installStatus === 'not-needed') return { ...base, state: 'not-needed' };
  const loaded = workspace.loadConfig(projectRoot);
  if (!loaded.ok) {
    if (record.ready) return { ...base, state: 'done' };
    return { ...base, state: 'unavailable', problem: 'config' };
  }
  const command = loaded.config.install;
  if (!command) return { ...base, state: installStatus === 'running' ? 'running' : 'not-needed' };
  const approval = workspace.commandApproval({ projectRoot, kind: 'install', command });
  const interrupted = installStatus === 'interrupted';
  const state = installStatus === 'running' || installStatus === 'done' ? installStatus
    : !approval.approved ? 'pending-approval' : installStatus === 'failed' || interrupted ? 'failed' : 'pending';
  const version = createHash('sha256').update(JSON.stringify([
    record.id, record.checkoutKey, projectRoot, threadId, cwd, loaded.config.source.sha256,
    command, installStatus, approval.approved ? approval.approvedAt : null,
  ])).digest('hex');
  return { ...base, command, version, state, approved: approval.approved, ...(interrupted ? { problem: 'interrupted' as const } : {}) };
}

/** 绑定用户打开确认框时看到的快照。配置哪怕只变了工作树布局也要重新核对。 */
export function checkInstall(ctx: AppContext, conn: Connection, params: unknown, action: 'approve' | 'revoke') {
  localCommandAccess(conn);
  const input = recordOf(params);
  const threadId = textOf(input, 'threadId');
  const version = textOf(input, 'expectedVersion', 128);
  const info = installInfo(ctx, conn, { threadId });
  if (!info.command || version !== info.version || JSON.stringify(info.command) !== JSON.stringify(input.command) ||
      (action === 'approve' && (info.approved || info.state === 'running' || info.state === 'done')) ||
      (action === 'revoke' && !info.approved)) {
    throw new RpcError('conflict', '项目配置、工作树或批准状态已更改，请重新核对');
  }
  return { projectRoot: info.projectRoot, kind: 'install' as const, command: info.command };
}

export function revokeInstall(ctx: AppContext, conn: Connection, params: RpcParams<'workspace.revokeInstall'>) {
  const input = checkInstall(ctx, conn, params, 'revoke');
  if (!revokeProjectCommand(ctx.orchestrator.store.db, input)) throw new RpcError('conflict', '这条命令的批准已撤回');
  return {};
}
