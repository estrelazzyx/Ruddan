import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { gitEnv, type ForgeRef } from '@marina/git-core';
import { RpcError, type PullRequest } from '@marina/contracts';
import { forgejoProject } from './forgejo-pr.ts';
import { readJson } from './pr-data.ts';
import { azureProject, openAzurePr } from './azure-pr.ts';

export type Draft = { base: string; title: string; body: string };

// 平台凭据只交给固定的公共 API 或本机明确配置的 Forgejo。拒绝路径转义和重定向。
export function supportedForge(forge: ForgeRef) {
  if (forge.kind === 'forgejo') return !!forgejoProject(forge);
  if (forge.kind === 'azure-devops') return !!azureProject(forge);
  return (forge.kind === 'bitbucket' ? forge.host === 'bitbucket.org'
    : ['github', 'gitlab', 'gitee'].includes(forge.kind) && forge.host === forge.kind + '.com')
    && !!forge.owner && (forge.kind === 'gitlab' || !forge.owner.includes('/'))
    && [...forge.owner.split('/'), forge.repo].every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..');
}

export async function platformToken(forge: ForgeRef) {
  if (!supportedForge(forge)) throw new RpcError('unsupported', '此地址不支持直接创建 PR');
  const azure = azureProject(forge);
  if (forge.kind === 'forgejo') return serviceCredential('forgejo.' + forge.host, null);
  if (azure) return serviceCredential('dev.azure.com.' + azure.organization, null);
  const token = await serviceCredential(forge.host, forge.kind === 'github' ? 'gh' : forge.kind === 'gitlab' ? 'glab' : null);
  if (forge.kind === 'bitbucket') bitbucketAuth(token); // 推送前核对格式
  return token;
}

export function bitbucketAuth(token: string) {
  if (!/^[^:\s]+@[^:\s]+:[^:\s]+$/.test(token)) throw new RpcError('unavailable', 'Bitbucket 凭据格式应为邮箱:API令牌');
  return 'Basic ' + Buffer.from(token).toString('base64');
}

export const bitbucketRoot = 'https://api.bitbucket.org/2.0/repositories/';

export async function serviceCredential(host: string, cliName: 'gh' | 'glab' | null) {
  const service = 'marina.' + host;
  const commands: string[][] = [];
  if (cliName) commands.push([cliName, 'auth', 'token', '--hostname', host]);
  if (process.platform === 'darwin') commands.push(['/usr/bin/security', 'find-generic-password', '-s', service, '-w']);
  if (process.platform === 'linux') commands.push(['secret-tool', 'lookup', 'service', service]);
  for (const command of commands) {
    try {
      const { stdout } = await promisify(execFile)(command[0]!, command.slice(1), {
        cwd: homedir(), env: gitEnv(), timeout: 15000, maxBuffer: 8192, encoding: 'utf8',
      });
      const token = stdout.trim();
      if (token && !/\s/.test(token)) return token;
    } catch { /* 不把命令、输出或凭据传到 RPC 错误里。 */ }
  }
  const cli = cliName ? cliName + ' auth login' : '';
  throw new RpcError('unavailable', `未找到平台登录凭据。请${cli ? '使用 ' + cli + ' 登录，或' : ''}在系统凭据库配置 ${service}。`);
}

export async function openPr(forge: ForgeRef, branch: string, draft: Draft, token: string,
  request: typeof fetch = fetch): Promise<PullRequest> {
  if (!supportedForge(forge)) throw new RpcError('unsupported', '此地址不支持直接创建 PR');
  const azure = azureProject(forge);
  if (azure) return openAzurePr(azure, branch, draft, token, request);
  const project = forge.owner + '/' + forge.repo;
  const lab = forge.kind === 'gitlab';
  const gitee = forge.kind === 'gitee';
  const bb = forge.kind === 'bitbucket';
  const forgejo = forgejoProject(forge);
  const url = forgejo ? forgejo.root + '/pulls'
    : bb ? bitbucketRoot + project + '/pullrequests'
    : lab ? 'https://gitlab.com/api/v4/projects/' + encodeURIComponent(project) + '/merge_requests'
    : (gitee ? 'https://gitee.com/api/v5' : 'https://api.github.com') + '/repos/' + project + '/pulls';
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (lab) headers['PRIVATE-TOKEN'] = token;
  else if (forgejo) headers.Authorization = 'token ' + token;
  else if (bb) headers.Authorization = bitbucketAuth(token);
  else if (!gitee) headers.Authorization = 'Bearer ' + token;
  const body = bb ? { title: draft.title, description: draft.body,
    source: { branch: { name: branch } }, destination: { branch: { name: draft.base } } }
    : lab ? { title: draft.title, description: draft.body, source_branch: branch, target_branch: draft.base }
    : { head: branch, ...draft, ...(gitee ? { access_token: token } : {}) };
  try {
    const response = await request(url, { method: 'POST', headers, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new RpcError('unavailable', `分支已推送，平台返回 HTTP ${response.status}。请检查权限、基准分支和已有 PR。`);
    }
    const result = await readJson(response).catch(() => { throw new Error(); }) as { id?: number; iid?: number; number?: number };
    const number = bb ? result.id : lab ? result.iid : result.number;
    if (!number || !Number.isSafeInteger(number) || number < 1) throw new Error();
    const path = bb ? '/pull-requests/' : lab ? '/-/merge_requests/' : gitee || forgejo ? '/pulls/' : '/pull/';
    return { id: String(number), url: 'https://' + forge.host + '/' + project + path + number,
      title: draft.title, state: 'open', checks: 'unknown', hasConflicts: null };
  } catch (error) {
    if (error instanceof RpcError) throw error;
    throw new RpcError('unavailable', '分支已推送，无法确定 PR 是否创建成功。请先到平台核对，避免重复创建。');
  }
}
