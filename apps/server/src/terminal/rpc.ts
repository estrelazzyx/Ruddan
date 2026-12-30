import { randomUUID } from 'node:crypto';
import { RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { invalid, optionalInt, recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import type { TerminalService } from './service.ts';
import { holdWorkspace } from '../workspace/usage.ts';

export type TerminalMethod = 'terminal.open' | 'terminal.close' | 'terminal.list' | 'terminal.write'
  | 'terminal.resize' | 'terminal.foreground' | 'terminal.ports' | 'terminal.detach';
type Handlers = { [M in TerminalMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => Promise<RpcResult<M>> };
const accepted = () => ({ accepted: true as const, commandId: randomUUID(), warning: null });

async function access(ctx: AppContext, conn: Connection) {
  if (conn.restrictToThread !== undefined || !conn.scopes.includes('thread:read')) {
    throw new RpcError('permission_denied', '当前连接无权访问用户终端');
  }
  try { return await ctx.terminals.get(); }
  catch { throw new RpcError('unavailable', '无法连接独立终端宿主，请检查数据目录与 PTY 环境'); }
}

function thread(ctx: AppContext, id: string, write: boolean) {
  const current = ctx.orchestrator.getThread(id);
  if (!current) throw new RpcError('not_found', '线程不存在');
  if (write && current.isArchived) throw new RpcError('conflict', '线程已归档，不能启动终端或输入');
  if (write && current.workspace === 'worktree' && current.branch === null) throw new RpcError('conflict', '线程的工作树已清理');
  return current;
}

async function target(ctx: AppContext, conn: Connection, raw: unknown, write = false) {
  const params = recordOf(raw);
  const id = textOf(params, 'terminalId');
  const service = await access(ctx, conn);
  const record = service.get(id);
  if (!record || record.kind !== 'user' || (params.threadId !== undefined && params.threadId !== record.threadId)) {
    throw new RpcError('not_found', '没有找到此用户终端');
  }
  thread(ctx, record.threadId, write);
  if (write && record.endedAt !== null) throw new RpcError('conflict', '终端已结束');
  return { id, service, record };
}

export async function userSnapshot(ctx: AppContext, conn: Connection, raw: unknown) {
  const input = recordOf(raw);
  const maxBytes = optionalInt(input, 'maxBytes', 1, 256 * 1024);
  const { service, id, record } = await target(ctx, conn, input);
  if (input.watch === true) {
    if (record.endedAt !== null) throw new RpcError('conflict', '终端已结束');
    conn.watchTerminal?.(id, service);
  }
  return service.snapshot(id, maxBytes);
}

// 同一线程并发打开面板时合并“接回或新建”请求，显式新建仍各自独立。
const opening = new WeakMap<TerminalService, Map<string, ReturnType<TerminalService['open']>>>();
export const terminalHandlers: Handlers = {
  'terminal.open': async (ctx, conn, params) => {
    const input = recordOf(params);
    const id = textOf(input, 'threadId');
    const cols = optionalInt(input, 'cols', 1, 10000) ?? 120;
    const rows = optionalInt(input, 'rows', 1, 10000) ?? 40;
    const service = await access(ctx, conn);
    const { cwd } = thread(ctx, id, true);
    const requests = opening.get(service) ?? new Map();
    opening.set(service, requests);
    if (input.reuse === true) {
      const live = service.listForThread(id).users.findLast(item => item.record.endedAt === null);
      if (live) return { terminal: live.record };
      const active = requests.get(id);
      if (active) return { terminal: await active };
    }
    const release = holdWorkspace(ctx.orchestrator, id);
    const started = service.open({ threadId: id, cwd, cols, rows }).finally(release);
    if (input.reuse === true) requests.set(id, started);
    try { return { terminal: await started }; }
    catch { throw new RpcError('unavailable', '无法启动用户终端，请检查线程目录和登录 Shell'); }
    finally { if (requests.get(id) === started) requests.delete(id); }
  },
  'terminal.list': async (ctx, conn, params) => {
    const id = textOf(recordOf(params), 'threadId');
    thread(ctx, id, false);
    return (await access(ctx, conn)).listForThread(id);
  },
  'terminal.write': async (ctx, conn, params) => {
    const data = textOf(recordOf(params), 'data', 65536);
    const { id, service } = await target(ctx, conn, params, true);
    await service.write(id, data);
    return accepted();
  },
  'terminal.resize': async (ctx, conn, params) => {
    const cols = optionalInt(params, 'cols', 1, 10000);
    const rows = optionalInt(params, 'rows', 1, 10000);
    if (!cols || !rows) invalid('终端尺寸不合法');
    const { id, service } = await target(ctx, conn, params, true);
    await service.resize(id, cols, rows);
    return accepted();
  },
  'terminal.close': async (ctx, conn, params) => {
    const { id, service } = await target(ctx, conn, params);
    if ((await service.closeTerminal(id)).endedAt === null) throw new RpcError('unavailable', '未收到终端退出通知，请刷新确认');
    return accepted();
  },
  'terminal.detach': async (_, conn, params) => {
    conn.unwatchTerminal?.(textOf(recordOf(params), 'terminalId'));
    return {};
  },
  'terminal.foreground': async (ctx, conn, params) => {
    const { id, service } = await target(ctx, conn, params);
    return { foreground: await service.foreground(id) };
  },
  'terminal.ports': async (ctx, conn, params) => {
    const { id, service } = await target(ctx, conn, params);
    return service.ports(id);
  },
};
