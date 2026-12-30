/** FR-OPS-05。活动日志只投影工具名和可确认安全的命令，不展示原始工具参数、摘要或输出。 */
import type { ActivityEntry, ThreadEventPayload } from '@marina/contracts';
import { createRedactor, PLACEHOLDER } from '@marina/security-core/redact';

type Call = Extract<ThreadEventPayload, { type: 'tool.call' }>;
type Display = Pick<ActivityEntry, 'kind' | 'name' | 'command'>;
const redactor = createRedactor();
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const secrets = /(?:\b(?:bearer|basic|digest|token|cookie|authorization|password|passwd|secret|api[-_ ]?key|private[-_ ]?key|ticket|sessionid)\b|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)|密钥|令牌|密码|口令|配对码|[a-z0-9_-]{32,})/i;
const address = /(?:[\\/@?%=<>$]|#(?!\d+\b)|\b(?:\d{1,3}\.){3}\d{1,3}\b|::|\b[\w.-]+:[\w.-]+|[a-z\d_-]+\.[a-z]{2,}\b)/i;

function sensitive(text: string) {
  return controls.test(text) || secrets.test(text) || address.test(text) || redactor.redact(text) !== text;
}

export function activityTitle(title: string): string {
  // 先检查完整标题，防止按长度截断后留下半截凭据。
  if (typeof title !== 'string' || title.length > 1024 || !title.trim() || sensitive(title)) return PLACEHOLDER;
  const chars = Array.from(title.trim());
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : chars.join('');
}

function toolName(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 96) return 'tool';
  // MCP 名称里可能带有服务端点或用户自定义的主机名，只取工具本身。
  const mcp = /^(?:mcp__[\w-]+__|[\w.-]+\/)([\w-]+)$/.exec(raw);
  const name = mcp?.[1] ?? raw;
  if (!/^[\p{L}][\p{L}\d_-]{0,47}$/u.test(name) || sensitive(name)) return 'tool';
  return mcp ? 'mcp/' + name : name;
}

const shell = /^(?:command|commandExecution|bash|shell|sh|zsh|powershell|terminal|execute|exec|(?:run|execute|exec)[_-]?(?:shell[_-]?)?(?:command|cmd)|shell[_-]?command)$/i;
const prompt = /^(?:\$\s+|(?:bash|shell|command|execute|执行命令|运行命令)(?:\s*[:：]\s*|\s+))/i;
const wrapper = /^(?:(?:\/usr)?\/bin\/)?(?:bash|zsh|sh)$/;

// 仅允许固定开发操作和无自由文本的参数。不能依靠令牌形状来判断任意位置参数是否安全。
const commands = [
  /^(?:pwd|whoami|date|uname(?: -[asrm])?|ls(?: -[lahtFrS1]+)*(?: (?:\.|src|tests?|apps|packages))?)$/,
  /^git (?:status|diff|log|show|branch|ls-files|rev-parse|worktree list)(?: (?:--(?:short|stat|cached|staged|check|name-only|name-status|oneline|porcelain|show-current|show-toplevel|no-pager|no-color|all|graph|decorate|abbrev-ref)|-[absuvpzd]+|-\d{1,3}|HEAD(?:~\d{1,3})?|\.))*$/,
  /^(?:npm|pnpm|yarn|bun) (?:ci|install|(?:run )?(?:test|build|dev|start|check|lint|typecheck|format|verify|test:smoke|build:web))(?: (?:--|--(?:silent|watch|runInBand|frozen-lockfile|offline|noEmit|check|coverage)|-s))*$/,
  /^(?:node --test|(?:npx )?(?:tsc|jest|vitest)|(?:python3? -m )?pytest|cargo (?:test|build|check|fmt|clippy)|go (?:test|build)|make(?: (?:test|build|check|clean))?|dotnet (?:test|build))(?: (?:--(?:noEmit|check|runInBand|watch|quiet|release)|run|-[qvx]+|\.\/\.\.\.))*$/,
  /^(?:node|npm|pnpm|yarn|bun|git|python3?|pip3?|cargo|rustc|go|java|dotnet|tsc|codex|claude|opencode) (?:--version|-v|version)$/,
  /^cat (?:package\.json|tsconfig\.json|README\.md|Cargo\.toml|go\.mod)$/,
];

function commandText(value: unknown): string | null {
  // ACP 可以上报 argv。仅解开明确的 shell 包装，不解析变量、引号嵌套、管道或重定向。
  if (Array.isArray(value)) {
    if (!value.length || value.length > 24 || !value.every(v => typeof v === 'string' && v.length > 0 && v.length <= 240)) return null;
    if (value.length === 3 && wrapper.test(value[0]) && /^-l?c$/.test(value[1])) value = value[2];
    else {
      if (value.length > 1 && value.some(v => /\s/.test(v))) return null;
      value = value.join(' ');
    }
  }
  if (typeof value !== 'string' || value.length > 240 || controls.test(value)) return null;
  const text = value.trim();
  const wrapped = /^(\S+) +-l?c +(['"])([^'"]+)\2$/.exec(text);
  const inner = wrapped && wrapper.test(wrapped[1]!) ? wrapped[3]! : text;
  const shown = inner.trim().replace(/ +/g, ' ');
  if (shown.length > 160 || !commands.some(pattern => pattern.test(shown))) return null;
  return redactor.redact(shown) === shown ? shown : null;
}

export function activityDisplay(event: Call): Display {
  const name = toolName(event.name);
  const named = shell.test(name);
  const hidden: Display = { kind: named ? 'command' : 'tool', name, command: null };
  // 只有执行类工具和 ACP 的无名工具允许投影命令。读文件或网页输入中也可能有 command 字段。
  if (!named && event.name !== 'tool') return hidden;
  const show = (value: unknown): Display => ({ kind: 'command', name, command: commandText(value) });
  const raw = event.input;
  if (raw == null || raw === '') {
    const summary = event.summary;
    if (typeof summary !== 'string' || summary.length > 240 || controls.test(summary)) return hidden;
    // Codex 旧记录只有命令摘要。普通工具的标题不当作命令。
    if (named || prompt.test(summary)) {
      const direct = show(summary);
      return direct.command === null ? show(summary.replace(prompt, '')) : direct;
    }
    return hidden;
  }
  if (typeof raw !== 'string' || raw.length > 4096) return hidden;
  if (!/^\s*[\[{"]/.test(raw)) return named ? show(raw) : hidden;
  // 预览可能被截断。此时不能回退到摘要，它也可能截断在凭据中间。
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return hidden; }
  if (Array.isArray(input) || typeof input === 'string') return named ? show(input) : hidden;
  if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'command')) return hidden;
  const { command, args } = input as Record<string, unknown>;
  if (args === undefined) return show(command);
  return show(typeof command === 'string' && Array.isArray(args) ? [command, ...args] : null);
}
