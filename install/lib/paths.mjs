// Ruddan 安装器与启动器共用的路径约定。
//
// 安装后的目录布局（默认 ~/.marina，可用 MARINA_HOME 覆盖）：
//   app/releases/<id>/              各个版本的程序副本
//   app/current -> releases/<id>    当前版本，切换是原子的（给更新和回滚用，FR-ENV-13）
//   runtime/node/                   私有的 Node 运行时，用户不需要预装（FR-INS-09）
//   bin/marina                      启动器。路径稳定，更新时不会被替换，
//                                   后台服务一律从这里启动（FR-ENV-11）
//   data/ log/ run/                 状态目录：数据库、日志、附件（FR-ENV-06）
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NODE_VERSION = '24.24.0';
export const NODE_DIST_BASE = 'https://nodejs.org/dist';
export const SERVICE_LABEL = 'dev.marina.server';
export const SERVICE_UNIT = 'marina.service';
export const SERVER_ENTRY = 'apps/server/src/main.ts';

/** 安装根目录。启动器和后台服务都通过 MARINA_HOME 指向同一个安装。 */
export function marinaHome(env = process.env) {
  return env.MARINA_HOME || join(homedir(), '.marina');
}

export function layout(home = marinaHome(), dataDir = process.env.MARINA_DATA_DIR) {
  // 单文件版解包到版本独占的程序目录。只认启动器自身所在的目录，状态沿用原有位置。
  const parent = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const standalone = dirname(parent) === join(home, 'standalone') && /^[0-9a-f]{64}$/.test(basename(parent));
  const program = standalone ? parent : home;
  return {
    home,
    ...(standalone ? { standalone: program } : {}),
    releases: join(program, 'app', 'releases'),
    current: join(program, 'app', 'current'),
    runtime: join(program, 'runtime'),
    nodeRoot: join(program, 'runtime', 'node'),
    nodeBin: join(program, 'runtime', 'node', 'bin'),
    node: join(program, 'runtime', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node'),
    npmCache: join(home, 'runtime', 'npm-cache'),
    bin: join(home, 'bin'),
    data: dataDir || join(home, 'data'),
    log: join(home, 'log'),
    run: join(home, 'run'),
    pidFile: join(home, 'run', 'server.pid'),
    portFile: join(home, 'run', 'server.port'),
    serverLog: join(home, 'log', 'server.log'),
  };
}

/** 当前生效的程序副本目录。 */
export function currentRelease(home) {
  return layout(home).current;
}

/** 服务端入口的绝对路径。 */
export function serverEntry(home) {
  return join(layout(home).current, SERVER_ENTRY);
}

/**
 * 命令行扩展 `apps/cli` 的入口文件。它用 package.json 的 `bin` 声明自己；
 * 没有声明、或声明的文件不存在时返回空字符串。
 */
export function cliEntry(home) {
  const cliDir = join(layout(home).current, 'apps', 'cli');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
  } catch {
    return '';
  }
  const bin = manifest?.bin;
  const relative = typeof bin === 'string' ? bin : bin && typeof bin === 'object' ? Object.values(bin)[0] : undefined;
  if (typeof relative !== 'string' || relative.length === 0) return '';
  const entry = join(cliDir, relative);
  return existsSync(entry) ? entry : '';
}

/** 把当前平台映射成 Node 官方发行包的名字后缀。 */
export function platformKey(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const table = {
    'darwin-arm64': 'darwin-arm64',
    'darwin-x64': 'darwin-x64',
    'linux-arm64': 'linux-arm64',
    'linux-x64': 'linux-x64',
  };
  const mapped = table[key];
  if (!mapped) throw new Error(`暂不支持的平台：${key}（目前支持 macOS 与 Linux，arm64 与 x64）`);
  return mapped;
}

export function nodeDistName(key = platformKey()) {
  return `node-v${NODE_VERSION}-${key}`;
}

export function nodeDownloadUrl(key = platformKey()) {
  return `${NODE_DIST_BASE}/v${NODE_VERSION}/${nodeDistName(key)}.tar.gz`;
}

export function shasumsUrl() {
  return `${NODE_DIST_BASE}/v${NODE_VERSION}/SHASUMS256.txt`;
}
