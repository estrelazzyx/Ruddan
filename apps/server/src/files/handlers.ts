import { RpcError, type RpcParams, type RpcResult } from '@marina/contracts';
import { invalid, optionalInt, optionalText, recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';
import { withFiles } from './root.ts';

export type FileMethod = 'workspace.files' | 'workspace.preview';
type Handlers = { [M in FileMethod]: (ctx: AppContext, conn: Connection, params: RpcParams<M>) => Promise<RpcResult<M>> };

async function input(conn: Connection, raw: unknown, browse: boolean) {
  if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能浏览项目目录');
  const params = recordOf(raw);
  const fields = browse ? ['threadId', 'path', 'query', 'offset'] : ['threadId', 'path'];
  if (Object.keys(params).some(key => !fields.includes(key))) invalid('未知的文件选择参数');
  const path = browse ? optionalText(params, 'path', 2048) ?? '' : textOf(params, 'path', 2048);
  const catalog = await import('./catalog.ts');
  if (path && !catalog.validPath(path)) invalid('只支持当前工作目录内的普通项目文件');
  return { id: textOf(params, 'threadId'), path, params, catalog };
}

export const fileHandlers: Handlers = {
  'workspace.files': async (ctx, conn, raw) => {
    const { id, path, params, catalog } = await input(conn, raw, true);
    const query = optionalText(params, 'query', 120)?.trim().toLowerCase() ?? '';
    const offset = optionalInt(params, 'offset', 0, 20_000) ?? 0;
    return withFiles(ctx, id, root => catalog.list(root, path, query, offset));
  },
  'workspace.preview': async (ctx, conn, raw) => {
    const { id, path, catalog } = await input(conn, raw, false);
    return withFiles(ctx, id, root => catalog.preview(root, path));
  },
};
