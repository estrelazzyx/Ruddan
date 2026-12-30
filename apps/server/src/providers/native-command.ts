import { unsafeLaunch } from './identity.ts';

/** 允许切换到的默认入口。通用 ACP 需要先在本机选择程序并保存为实例。 */
export function defaultProgram(id: string): string | undefined {
  return ['codex', 'claude', 'opencode'].includes(id) ? id : undefined;
}

/** Web、首启与命名实例共用默认的 stdio 入口。显式写出的 app-server 不重复追加。 */
export function nativeCommand(driver: string, command: string[]): string[] {
  if (driver !== 'codex' || command.slice(1).includes('app-server')) return command;
  return [...command, 'app-server'];
}

const claudeOwned = new Set(['-p', '--print', '--input-format', '--output-format', '--permission-mode',
  '--permission-prompt-tool', '--resume', '-r', '--continue', '-c', '--session-id']);
const codexOwned = new Set(['-a', '-s', '--ask-for-approval', '--sandbox', '--listen', '--startup-sign-out',
  '--startup-oauth', '--print-startup-config', '--startup-client-info', '--log-dir', '--code-mode-host']);
const globalOption = new Set(['--profile', '-p', '--enable', '--disable', '--config', '-c']);

export function nativeIssue(driver: string, command: readonly string[], env?: Readonly<Record<string, string>>): string | null {
  const args = command.slice(1);
  const issue = unsafeLaunch(args, env);
  if (issue) return issue;
  if (driver === 'claude' && args.some(a => claudeOwned.has(a.split('=', 1)[0]!))) {
    return '请移除由 Claude Code 驱动管理的会话、审批或输入输出参数';
  }
  if (driver !== 'codex') return null;
  if (args.filter(a => a === 'app-server').length > 1 || args.some(a => {
    const flag = a.split('=', 1)[0]!;
    if (a === '--listen=stdio://') return false;
    return codexOwned.has(flag) || /^-([as])[^-]/.test(a) ||
      /^(?:--config=|-c)?(?:sandbox_mode|approval_policy)\s*=/.test(a);
  })) return 'Codex 的本地连接和审批模式由主机管理，请移除冲突参数';
  if (!args.includes('app-server')) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!globalOption.has(arg.split('=', 1)[0]!) ||
          (!arg.includes('=') && (!args[++i] || args[i]!.startsWith('-')))) {
        return 'Codex 启动参数可留空。如需指定子命令，请使用 app-server';
      }
    }
  }
  return null;
}
