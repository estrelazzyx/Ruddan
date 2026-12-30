/**
 * 启动提供方子进程时要守的几条线。这里只认变量名和参数的形状，不认任何厂商（DP-3）。
 * - 环境变量按白名单继承。服务进程碰巧带着的凭据（例如启动它的 shell 里的 API key）不流进子进程（FR-PRV-03）。
 * - 密钥不进命令行参数：同机其他用户用 ps 就看得到（FR-PRV-16）。
 * - 实例的默认参数里不得有跳过审批的参数：新线程默认监督（FR-PRM-02、平台红线 4）。
 */

/**
 * 子进程默认继承的变量：只有运行环境需要的那些。
 * SSH_AUTH_SOCK 是用户 ssh 代理的套接字地址，不是密钥本身；没有它，智能体里的 git push 用不了用户的密钥。
 */
export const BASE_ENV_NAMES: readonly string[] = [
  'PATH',
  ...(process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'USERPROFILE', 'USERNAME', 'LOCALAPPDATA', 'APPDATA'] : []),
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'NO_COLOR',
];

const CREDENTIAL_WORD =
  '(?:KEY(?:_ID)?|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|PASSPHRASE|CREDENTIALS?|AUTH|OAUTH|COOKIE)';

/** 名字以 KEY、TOKEN、SECRET 这类词结尾。只是兜底；真正的保证来自上面的白名单。 */
export function isCredentialLikeName(name: string): boolean {
  return new RegExp(`(?:^|_)${CREDENTIAL_WORD}$`, 'i').test(name.replaceAll('-', '_'));
}

/**
 * 子进程的环境变量：基础变量（实例配置了就用实例的值，否则继承服务进程的）加上实例显式配置的变量。
 * 服务进程里的其他变量一律不带，所以实例没配置的凭据不会泄漏给子进程（FR-PRV-03）。
 */
export function buildChildEnv(
  serverEnv: Readonly<Record<string, string | undefined>>,
  instanceEnv: Readonly<Record<string, string>>,
  baseNames: readonly string[] = BASE_ENV_NAMES,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of baseNames) {
    const configured = instanceEnv[name];
    if (configured !== undefined) {
      env[name] = configured;
      continue;
    }
    const inherited = serverEnv[name];
    if (inherited !== undefined && inherited !== '' && !isCredentialLikeName(name)) env[name] = inherited;
  }
  for (const [name, value] of Object.entries(instanceEnv)) {
    // 凭据不能以明文配在实例上（会原样落库）；要交给子进程就登记为密钥。
    if (isCredentialLikeName(name)) {
      throw new Error(`环境变量“${name}”看起来是凭据。请把它登记为密钥（secretNames），不要直接配成环境变量`);
    }
    env[name] = value;
  }
  return env;
}

/**
 * 第一个带着密钥的参数的下标：`--api-key=…`，或者 `--api-key …`（值在下一个参数里）。没有则返回 -1。
 * 认的是参数的形状：以 key、token、secret 这类词结尾的开关。
 */
export function findSecretArg(args: readonly string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const match = /^(--?[A-Za-z0-9][A-Za-z0-9_-]*)(=([\s\S]*))?$/.exec(args[index] ?? '');
    if (match === null) continue;
    const flag = match[1];
    if (flag === undefined || !isCredentialLikeName(flag)) continue;
    // 开关后面带着值，或者下一个参数就是它的值。
    if (match[2] !== undefined) return index;
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith('-')) return index;
  }
  return -1;
}

// security-allow(fake-permission): 这是拦截名单，用来拒绝跳过审批的参数，不是在伪造应答
const BYPASS_ARG =
  /^--?(?:dangerously-skip-permissions|dangerously-bypass(?:-[a-z0-9-]+)?|skip-permissions|bypass-permissions|yolo|full-auto|auto-approve(?:-all)?|approve-all)$/i;

/** 第一个会跳过审批的参数的下标，没有则返回 -1。 */
export function findApprovalBypassArg(args: readonly string[]): number {
  return args.findIndex((arg) => BYPASS_ARG.test(arg.split('=', 1)[0] ?? ''));
}
