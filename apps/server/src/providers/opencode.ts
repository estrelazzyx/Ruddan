import type { ProviderAdapter } from '@marina/provider-core';
import { createOpenCodeAdapter, parseServeCommand } from '@marina/provider-opencode';
import { buildChildEnv, findSecretArg, isCredentialLikeName } from './policy.ts';

const native = createOpenCodeAdapter({ envIsComplete: true });
const levels = new Set(['all', 'trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'none']);
const flagsHint = 'OpenCode 2 由 Ruddan 管理监听地址、端口和连接。启动参数可留空，或仅设置 --log-level 和 --print-logs。';

/** 在保存目录和启动计划前检查。避免将连接字符串、访问凭据或另一个服务的启动参数写进历史。 */
function validate(command: readonly string[], env: Readonly<Record<string, string>> = {}) {
  if (findSecretArg(command.slice(1)) !== -1 || Object.keys(env).some(isCredentialLikeName)) {
    return '请在 OpenCode 官方程序中配置账号，不能在参数或环境变量中保存凭据。';
  }
  if (Object.keys(env).some(name => /^OPENCODE_(?:SERVER|PASSWORD|CONFIG_CONTENT|SERVICE|CORS|AUTH)/i.test(name))) return flagsHint;
  let args: string[];
  try { args = parseServeCommand(command).args; } catch { return flagsHint; }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--print-logs') continue;
    const value = arg === '--log-level' ? args[++index] : arg.startsWith('--log-level=') ? arg.slice(12) : null;
    if (!value || !levels.has(value)) return flagsHint;
  }
  return null;
}

export const openCodeAdapter: ProviderAdapter = {
  ...native,
  validateLaunch: validate,
  startSession(input, emit) {
    const problem = validate(input.command, input.env);
    if (problem) throw new Error(problem);
    return native.startSession({ ...input, env: input.env ?? buildChildEnv(process.env, {}) }, emit);
  },
};
