/**
 * 桌面壳启动时怎么处理「服务端」与「显示哪个来源」。纯逻辑，不碰进程与窗口，所以能直接测。
 * Rust 那一侧（src-tauri/src/lib.rs）照着这里的规则再写一遍。
 *
 * 三条规则，与 apps/desktop-macos（现在就能运行的 macOS 原生壳）一致，两个壳并存、互不替代：
 *
 * 1. **不自己管服务端进程。** 服务端归启动器管：能复用就复用，没在运行就 `marina start`。
 *    关掉窗口服务端照常运行（FR-ENV-01），后台服务也一律从 `bin/marina` 这份不会被更新替换的副本启动（FR-ENV-11）。
 *    一个环境只有一个服务端（DP-1）：界面、命令行、桌面壳都只是它的客户端，所以绝不起第二个去抢同一份数据目录。
 * 2. **只信任一个来源。** 只显示启动时那一个来源（本机是回环地址）的页面。别的来源不留在应用里，自定义协议一律拒绝。
 * 3. **`--url <地址>` 是仅远程模式**（FR-RMT-14）：连一个已经在运行的服务端，不在本机启动。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';

export class StartupError extends Error {
  /** true 表示是参数写错了。 */
  readonly usage: boolean;

  constructor(message: string, options: { usage?: boolean } = {}) {
    super(message);
    this.name = 'StartupError';
    this.usage = options.usage === true;
  }
}

export type StartupPlan =
  /** 仅远程：显示这个地址，不在本机启动任何东西。 */
  | { action: 'remote'; url: string; origin: string }
  /** 本机：经启动器启动或复用服务端，然后显示它。 */
  | { action: 'local'; home: string; launcher: string; env: Record<string, string> }
  /** 这台机器上还没有装 Ruddan（没有启动器）。 */
  | { action: 'not-installed'; home: string; reason: 'no-launcher' };

/** 安装根目录：MARINA_HOME，没有就是 ~/.marina（与 install/lib/paths.mjs 的 marinaHome 相同）。 */
export function marinaHome(env: Record<string, string | undefined> = process.env): string {
  return env['MARINA_HOME'] || join(homedir(), '.marina');
}

/** 取一个参数的值。--url x 与 --url=x 都认。 */
export function argumentOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  const prefix = `--${name}=`;
  const inline = argv.find((token) => token.startsWith(prefix));
  return inline === undefined ? undefined : inline.slice(prefix.length);
}

/** 本机启动器名称与原生壳内嵌的可执行文件相同。 */
export function launcherPath(home: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? win32.join(home, 'bin', 'marina.exe') : join(home, 'bin', 'marina');
}

export function planStartup(facts: {
  argv: readonly string[];
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** 文件在不在。测试里换掉。 */
  exists?: (path: string) => boolean;
}): StartupPlan {
  const platform = facts.platform ?? process.platform;
  const exists = facts.exists ?? existsSync;
  const url = argumentOf(facts.argv, 'url');
  const askedForUrl = facts.argv.some((token) => token === '--url' || token.startsWith('--url='));
  if (askedForUrl) {
    let parsed: URL;
    try {
      // 写了 --url 却没给值（或者给了空的）也走这里：new URL(undefined) 会抛，报出来的话是一样的。
      if (!url || !/^https?:\/\/[^/?#\\]/i.test(url) || /[\r\n\t\\]/.test(url)) throw new Error();
      parsed = new URL(url);
    } catch {
      throw new StartupError('--url 后面需要完整的 HTTP 或 HTTPS 地址，例如 --url http://127.0.0.1:47100', { usage: true });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new StartupError(`--url 只接受 http:// 或 https:// 的地址，不是 ${parsed.protocol}//`, { usage: true });
    }
    if (parsed.username !== '' || parsed.password !== '' || url.includes('?') || url.includes('#')) {
      throw new StartupError('--url 的地址里不要带用户名密码、查询串或 #片段：凭据不放进地址', { usage: true });
    }
    const origin = parsed.origin;
    return { action: 'remote', url: `${origin}${parsed.pathname.replace(/\/+$/, '')}`, origin };
  }
  const home = marinaHome(facts.env);
  const launcher = launcherPath(home, platform);
  if (!exists(launcher)) return { action: 'not-installed', home, reason: 'no-launcher' };
  return { action: 'local', home, launcher, env: { MARINA_HOME: home } };
}

/**
 * 从启动器的输出里取界面地址。它只会说这几种话：
 * 「服务端已启动：http://127.0.0.1:PORT（进程 N）」「已通过后台服务启动：…」「服务端已在运行：…」。
 * 只认回环地址：启动器只监听回环，输出里出现别的地址就当没取到。
 */
export function urlFromOutput(text: string): string | null {
  const match = /http:\/\/(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]):(\d+)/.exec(text);
  const port = Number(match?.[1]);
  return match && port > 0 && port <= 65535 && URL.canParse(match[0]) ? match[0] : null;
}

/** 启动器记下的端口（run/server.port，一行一个数字）。没有、或写得不对，返回 0。 */
export function readServerPort(home: string, exists: (path: string) => boolean = existsSync, read: (path: string) => string = readText): number {
  const file = join(home, 'run', 'server.port');
  if (!exists(file)) return 0;
  const raw = read(file).trim();
  if (!/^\d+$/.test(raw)) return 0;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : 0;
}

function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

/**
 * 一个地址能不能留在应用里显示。只认启动时那一个来源。
 * - 同一个来源：留下。
 * - 别的 http(s) 来源：不留（交给系统浏览器是壳的事，这里只下判断）。
 * - 其余协议（file:、javascript:、自定义协议、data:）：拒绝。
 */
export function classifyNavigation(target: string, allowedOrigin: string): 'allow' | 'external' | 'refuse' {
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return 'refuse';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return 'refuse';
  return parsed.origin === allowedOrigin ? 'allow' : 'external';
}
