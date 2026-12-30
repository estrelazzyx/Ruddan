import { opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { cloneProject, openProject, ProjectError, type OpenedProject } from '@marina/onboarding-core';
import { RpcError, type FolderList, type OpenedProjectView } from '@marina/contracts';
import { invalid, optionalInt, optionalText, textOf, type Params } from '../params.ts';
import type { AppContext } from '../rpc.ts';
import type { Progress } from './state.ts';

export function absolute(path: string) {
  if (!isAbsolute(path) || /[\p{Cc}\p{Cf}]/u.test(path)) invalid('请选择本机绝对路径');
  return path;
}

/** 只在主动打开目录选择器时调用。列一层目录名，不读取文件、隐藏项或链接里的内容。 */
export async function folders(p: Params): Promise<FolderList> {
  const path = absolute(optionalText(p, 'path', 4096) ?? homedir());
  const search = optionalText(p, 'search', 128)?.trim().toLowerCase() ?? '';
  const offset = optionalInt(p, 'offset', 0, 1_000_000) ?? 0;
  try {
    const root = await realpath(path);
    const parent = dirname(root);
    const names: string[] = [];
    for await (const dirent of await opendir(root)) {
      const name = dirent.name;
      if (!dirent.isDirectory() || name.startsWith('.') || /[\p{Cc}\p{Cf}]/u.test(name) || !name.toLowerCase().includes(search)) continue;
      names.push(name);
      if (names.length > 50_000) throw new RpcError('unavailable', '此目录包含很多子目录，请输入名称缩小范围');
    }
    names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return { path: root, parent: parent === root ? null : parent, folders: names.slice(offset, offset + 80), more: names.length > offset + 80 };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError('not_found', '目录不存在或无权访问');
  }
}

/** 克隆只允许标准的远端或本地绝对路径，拒绝把查询串、账号或自定义传输带入仓库配置。 */
function source(remote: string) {
  if (isAbsolute(remote)) return absolute(remote);
  if (/^git@[\w.-]+:[\w./-]+$/.test(remote)) return remote;
  if (!/^(?:https|ssh):\/\//.test(remote) || /[?#\\\s\p{Cc}]/u.test(remote)) invalid('请使用 HTTPS、SSH 或本仓库的绝对路径');
  let url: URL;
  try { url = new URL(remote); } catch { invalid('仓库地址无效'); }
  if (!url.hostname || url.password || (url.username && (url.protocol !== 'ssh:' || url.username !== 'git'))) {
    invalid('请移除地址中的账号和凭据');
  }
  return remote;
}

export async function chooseProject(ctx: AppContext, previous: Progress, p: Params, clone: boolean) {
  let opened: OpenedProject;
  try {
    opened = clone
      ? await cloneProject({
        remote: source(textOf(p, 'remote', 4096)), parentDir: absolute(textOf(p, 'parentDir', 4096)),
        ref: optionalText(p, 'ref', 255), depth: optionalInt(p, 'depth', 1, 1_000_000),
      })
      : await openProject(absolute(textOf(p, 'path', 4096)));
  } catch (error) {
    if (error instanceof RpcError) throw error;
    if (error instanceof ProjectError) {
      const data = { reason: error.code };
      if (error.code === 'E_DESTINATION_EXISTS') throw new RpcError('conflict', '目标目录已存在，未覆盖', data);
      if (error.code === 'E_NOT_A_DIRECTORY') throw new RpcError('not_found', '请选择现有目录', data);
      if (error.code === 'E_CLONE_FAILED' || error.code === 'E_TIMEOUT') {
        throw new RpcError('unavailable', '无法克隆仓库，请检查地址、分支与本机 Git 登录状态', data);
      }
      throw new RpcError('invalid_params', '请检查仓库地址和分支', data);
    }
    throw new RpcError('unavailable', '无法访问目录，请检查位置与读写权限');
  }
  return ctx.orchestrator.store.db.transaction(() => {
    const info = ctx.projects.open(opened.path);
    const project: OpenedProjectView = { ...opened, id: info.id, name: info.title };
    const progress = ctx.firstRun.step(previous, { type: clone ? 'project.cloned' : 'project.opened', path: info.root });
    return { ...ctx.firstRun.view(ctx, progress), project };
  });
}
