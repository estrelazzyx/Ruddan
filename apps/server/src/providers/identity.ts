import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { RpcError, type ProviderInstanceConfig } from '@marina/contracts';
import { invalid, isRecord, recordOf, textOf, type Params } from '../params.ts';
import { validateInstance } from './instances.ts';
import { buildChildEnv, findApprovalBypassArg, findSecretArg, isCredentialLikeName } from './policy.ts';

const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const managed = /^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR|TEMP|TMP|XDG_.+|CODEX_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_TMPDIR|OPENCODE_(?:CONFIG.*|DB|DATA.*|SERVER.*|AUTH.*|PASSWORD|SERVICE.*|CORS.*)|SSH_AUTH_SOCK|SSH_AGENT_PID|NODE_OPTIONS|(?:DYLD|LD)_.+|BASH_ENV|ENV|ZDOTDIR|PATH)$/i;
const sensitiveValue = /(?:^|\s)(?:Bearer|Basic)\s+\S+|:\/\/[^/\s@]+:[^/\s@]+@|(?:^|[?&\s;])(?:access_token|api[_-]?key|password|secret|auth_token)=\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const privateFlag = /^(?:--(?:permission-mode|approval-policy|ask-for-approval|permissions|dangerously-skip-permissions|allow-dangerously-skip-permissions|session-id|resume|config-dir|data-dir|user-data-dir|settings|settings-sources|config)|-c)(?:=|$)/;
export const supportsIdentity = (id: string) => ['acp', 'claude', 'codex', 'opencode'].includes(id);

export function fields(raw: unknown, keys: string[]): Params {
  const p = recordOf(raw);
  if (Object.keys(p).some(name => !keys.includes(name))) invalid('包含未知的实例设置项');
  return p;
}

export function unsafeLaunch(args: readonly string[], env: Readonly<Record<string, string>> = {}): string | null {
  if (findSecretArg(args) !== -1 || args.some(a => sensitiveValue.test(a)) ||
    Object.entries(env).some(([k, v]) => isCredentialLikeName(k) || sensitiveValue.test(v))) {
    return '参数或环境变量包含凭据，请在官方程序中登录。';
  }
  if (findApprovalBypassArg(args) !== -1) return '不能在启动参数中跳过审批，请在新线程中选择运行模式。';
  return null;
}

export function readConfig(value: unknown): ProviderInstanceConfig {
  const p = fields(value, ['driverId', 'label', 'program', 'args', 'env', 'dataDir', 'maxConcurrentTurns']);
  const driverId = textOf(p, 'driverId', 64);
  const label = textOf(p, 'label', 72).trim();
  const program = textOf(p, 'program', 1024).trim();
  if (!supportsIdentity(driverId)) invalid('请选择支持独立身份的智能体驱动');
  if (!label || controls.test(label) || sensitiveValue.test(label)) invalid('请填写简短的实例名称');
  if (controls.test(program) || sensitiveValue.test(program) ||
      (!isAbsolute(program) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(program))) {
    invalid('请填写程序名或可执行文件的绝对路径，将启动参数分开填写');
  }
  const dir = p.dataDir;
  if (dir !== null && (typeof dir !== 'string' || !isAbsolute(dir) || controls.test(dir) || dir.length > 4096)) {
    invalid('数据目录应留空，或填写本机目录的绝对路径');
  }
  const args = p.args;
  if (!Array.isArray(args) || args.length > 31 ||
      !args.every(a => typeof a === 'string' && a.length > 0 && a.length <= 4096 && !controls.test(a))) invalid('请按行填写启动参数，最多 31 项');
  const env = p.env;
  if (!isRecord(env) || Object.keys(env).length > 64 || !Object.entries(env).every(([name, val]) =>
    /^[A-Za-z_][A-Za-z_0-9]{0,127}$/.test(name) && name !== '__proto__' && !managed.test(name) &&
    typeof val === 'string' && val.length <= 4096 && !controls.test(val))) invalid('环境变量格式不正确，或覆盖了由主机管理的隔离设置');
  const maxConcurrentTurns = p.maxConcurrentTurns;
  if (typeof maxConcurrentTurns !== 'number' || !Number.isSafeInteger(maxConcurrentTurns) ||
      maxConcurrentTurns < 1 || maxConcurrentTurns > 64) invalid('并发回合数应为 1 到 64 的整数');
  const config = { driverId, label, program, dataDir: dir, args: [...args], env: { ...env } as Record<string, string>, maxConcurrentTurns };
  const issue = unsafeLaunch(args, config.env) ?? validateInstance({ ...config, secretNames: [] });
  if (issue) invalid(issue);
  if (args.some(a => privateFlag.test(a))) invalid('启动参数不能覆盖身份目录、审批模式或会话编号');
  return config;
}

export function overlaps(a: string, b: string): boolean {
  const inside = (parent: string, child: string) => {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  };
  return inside(a, b) || inside(b, a);
}

export function directoryKey(path: string): string {
  const st = statSync(path, { bigint: true });
  if (!st.isDirectory()) throw new Error('请指定目录');
  return st.dev + '/' + st.ino;
}

/** 用户指定的目录必须已存在。只在自动分配时创建新的空目录，不扫描目录内容。 */
export function profileHome(host: string, explicit: string | null, unique: string): string {
  const root = realpathSync(host);
  try {
    if (explicit !== null) {
      const dir = realpathSync(explicit);
      const personal = realpathSync(homedir());
      if (dir === personal || personal.startsWith(dir + sep) || overlaps(root, dir)) invalid('请选择专用的身份目录，不能使用主机数据目录或个人主目录');
      directoryKey(dir);
      return dir;
    }
    const base = join(root, 'provider-homes');
    mkdirSync(base, { recursive: true, mode: 0o700 });
    if (realpathSync(base) !== base) invalid('实例存储目录已变化，请检查后重试');
    const dir = join(base, unique);
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  } catch (error) {
    if (error instanceof RpcError) throw error;
    return invalid('无法使用该目录。请先创建专用文件夹，或留空由主机分配。');
  }
}

/** 仅核对程序将直接使用的目录。每一级都必须是该身份下的目录，含未创建的空路径。 */
export function checkIdentityFolders(driver: string, home: string): void {
  const folders = ['.tmp', '.config', '.cache', '.local', '.local/share', '.local/state',
    'AppData', 'AppData/Roaming', 'AppData/Local'];
  if (driver === 'codex') folders.push('.codex');
  if (driver === 'claude') folders.push('.claude');
  if (driver === 'opencode') folders.push('.config/opencode', '.cache/opencode', '.local/share/opencode', '.local/state/opencode');
  try {
    for (const item of folders) {
      const info = lstatSync(join(home, item), { throwIfNoEntry: false });
      if (info && !info.isDirectory()) throw new Error();
    }
  } catch {
    throw new RpcError('conflict', '实例的身份目录包含链接、非目录或无法读取的路径，请检查专用目录');
  }
}

/** 独立主目录和 XDG 目录解决配置串用，不构成操作系统沙箱。 */
export function isolatedEnv(driver: string, home: string, values: Readonly<Record<string, string>>): Record<string, string> {
  checkIdentityFolders(driver, home);
  const temp = join(home, '.tmp');
  try {
    mkdirSync(temp, { mode: 0o700, recursive: true });
    if (!lstatSync(temp).isDirectory() || realpathSync(temp) !== temp) throw new Error();
  } catch { throw new RpcError('conflict', '实例临时目录不可用，已停止启动'); }
  const env = buildChildEnv(process.env, values);
  delete env.SSH_AUTH_SOCK;
  delete env.SSH_AGENT_PID;
  return Object.assign(env, identityDirectories(driver, home));
}

function identityDirectories(driver: string, home: string): Record<string, string> {
  const temp = join(home, '.tmp');
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TMPDIR: temp, TMP: temp, TEMP: temp, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'), XDG_RUNTIME_DIR: temp,
  };
  if (driver === 'codex') env.CODEX_HOME = join(home, '.codex');
  if (driver === 'claude') env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  return env;
}

/** 独立的交互式登录不走 Ruddan 的输入输出。这里只拼接经引用的绝对路径和内置常量。 */
export function signInCommand(driver: string, home: string, program: string): string {
  const action = driver === 'codex' ? 'login' : driver === 'claude' ? 'auth login'
    : driver === 'opencode' ? 'auth login --standalone' : null;
  if (!action || process.platform === 'win32') throw new RpcError('unsupported', '此环境暂不提供终端登录命令');
  if (![home, program].every(path => path.startsWith('/') && !controls.test(path))) invalid('请检查程序与身份目录的完整路径');
  isolatedEnv(driver, home, {}); // 与线程启动相同的目录复核和临时目录准备。
  const quote = (path: string) => "'" + path.replaceAll("'", "'\"'\"'") + "'";
  // 只展开固定的 $PWD。任何用户参数、自定义环境或主机变量值都不写入剪贴板。
  const dirs = Object.entries(identityDirectories(driver, '$PWD')).map(([k, v]) => k + '="' + v + '"');
  return ['(cd -P', quote(home), '&& /usr/bin/env -i PATH="$PATH" LANG="${LANG:-C}" TERM="${TERM:-xterm}"',
    ...dirs, quote(program), action + ')'].join(' ');
}
