// 安装器的第二步。install.sh 负责不需要 Node 的部分（取运行时、放程序副本），
// 之后的步骤都在这里做：装依赖、切换当前版本、写启动器、挂到搜索路径、启动。
import { spawnSync } from 'node:child_process';
import {
  accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { layout } from './lib/paths.mjs';

const KEEP_RELEASES = 3;

function die(message) {
  console.error(`安装失败：${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { home: '', release: '', start: true, link: true, allowMissingWeb: process.env.MARINA_ALLOW_MISSING_WEB === '1' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--home') options.home = argv[++index];
    else if (arg === '--release') options.release = argv[++index];
    else if (arg === '--no-start') options.start = false;
    else if (arg === '--no-path') options.link = false;
    else if (arg === '--allow-missing-web') options.allowMissingWeb = true;
    else die(`不认识的参数：${arg}`);
  }
  if (!options.home || !options.release) {
    die('用法：node install.mjs --home <安装根目录> --release <程序副本目录> [--no-start] [--no-path] [--allow-missing-web]');
  }
  return options;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** 启动器的壳。生成一次之后更新时不再改动，后台服务始终从这条稳定路径启动（FR-ENV-11）。 */
export function renderLauncher(home) {
  const dirs = layout(home);
  return `#!/bin/sh
# Ruddan 启动器的壳。由安装器生成，更新时不会被替换（FR-ENV-11）。
# 真正的逻辑在 app/current/install/lib/launcher.mjs。
MARINA_HOME=${shellQuote(dirs.home)}
export MARINA_HOME
exec ${shellQuote(join(dirs.nodeBin, 'node'))} ${shellQuote(join(dirs.current, 'install', 'lib', 'launcher.mjs'))} "$@"
`;
}

/** 原子地把“当前版本”指向新的程序副本：先建临时链接，再改名覆盖。 */
export function switchCurrent(release, link) {
  if (existsSync(link) && !lstatSync(link).isSymbolicLink()) {
    throw new Error(`${link} 已经存在，而且不是链接。请先把它移走。`);
  }
  const tmp = `${link}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(release, tmp);
  renameSync(tmp, link);
}

/** 只保留最近几个副本，回滚时还有得选；正在使用的那个再旧也不会被删。 */
export function pruneReleases(releases, current, keep = KEEP_RELEASES) {
  const names = readdirSync(releases).sort();
  let excess = names.length - keep;
  for (const name of names) {
    if (excess <= 0) break;
    const dir = join(releases, name);
    if (dir === current) continue;
    rmSync(dir, { recursive: true, force: true });
    excess -= 1;
  }
}

/**
 * 安装依赖时禁用了安装脚本，node-pty 预编译包里的 spawn-helper 会缺可执行位，
 * 伪终端起不来（实测：posix_spawnp failed）。跑一次仓库自带的兜底脚本把它补上。
 */
function fixNativeHelpers(dirs, release) {
  const script = join(release, 'scripts', 'postinstall.mjs');
  if (!existsSync(script)) return;
  const result = spawnSync(join(dirs.nodeBin, 'node'), [script], { cwd: release, encoding: 'utf8' });
  if (result.status !== 0) {
    console.warn(`提示：原生模块的兜底修复脚本没有跑成功（退出码 ${result.status}），伪终端可能起不来。`);
  }
}

function runNpm(dirs, args, cwd) {
  const npm = join(dirs.nodeRoot, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(npm)) die(`安装器里找不到 npm：${npm}`);
  return spawnSync(join(dirs.nodeBin, 'node'), [npm, ...args], {
    cwd,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${dirs.nodeBin}:${process.env.PATH || ''}`,
      npm_config_cache: dirs.npmCache,
      npm_config_update_notifier: 'false',
      // 发行版已包含对应版本的头文件，node-gyp 无需再次联网下载。
      npm_package_config_node_gyp_nodedir: dirs.nodeRoot,
    },
  });
}

function installDependencies(dirs, release) {
  console.log('安装依赖……');
  const command = existsSync(join(release, 'package-lock.json')) ? 'ci' : 'install';
  const result = runNpm(dirs, [command, '--ignore-scripts', '--no-audit', '--no-fund', '--logs-dir', join(dirs.log, 'npm')], release);
  if (result.status !== 0) die(`依赖没有装完（npm 退出码 ${result.status}）。`);
}

/** 只构建缺少预编译组件的平台，并在切换版本前用私有 Node 验证原生绑定。 */
function prepareTerminal(dirs, release) {
  const load = () => spawnSync(join(dirs.nodeBin, 'node'), [
    '--no-global-search-paths', '--input-type=commonjs', '-e', "require('./node_modules/node-pty')",
  ], { cwd: release, encoding: 'utf8' });
  if (load().status === 0) return;
  if (process.platform === 'linux') {
    console.log('使用私有 Node 的头文件构建终端组件……');
    const result = runNpm(dirs, ['rebuild', 'node-pty', '--no-audit', '--no-fund', '--logs-dir', join(dirs.log, 'npm')], release);
    if (result.status === 0 && load().status === 0) return;
    die('终端组件不可用。请确认已安装 Python 3、make、C++ 编译器，且 npm 允许构建 node-pty，或改用单文件版。');
  }
  die('私有运行时无法载入终端组件 node-pty，请检查平台和安装包。');
}

/**
 * Web 界面在安装时构建：服务端提供的是程序副本里的 apps/web/dist。
 * 构建工具在开发依赖里，所以先装全，构建完再把开发依赖剪掉。
 */
function buildWeb(dirs, release, allowMissing) {
  const webDir = join(release, 'apps', 'web');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(webDir, 'package.json'), 'utf8'));
  } catch {
    return;
  }
  if (typeof manifest?.scripts?.build !== 'string') return;
  console.log('构建 Web 界面……');
  const result = runNpm(dirs, ['run', 'build', '--logs-dir', join(dirs.log, 'npm')], webDir);
  if (result.status === 0 && existsSync(join(webDir, 'dist', 'index.html'))) return;
  if (!allowMissing) die('Web 界面没有构建成功，装出来的产品没有界面。开发期可以加 --allow-missing-web 跳过。');
  console.warn('提示：Web 界面没有构建成功，这次安装里没有界面（开发期可接受）。');
}

/** 剪掉开发依赖：装出来的产品只带运行时需要的东西。 */
function pruneDevDependencies(dirs, release) {
  const result = runNpm(dirs, ['prune', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--logs-dir', join(dirs.log, 'npm')], release);
  if (result.status !== 0) console.warn(`提示：开发依赖没有剪干净（npm 退出码 ${result.status}），不影响使用。`);
}

/** 后台服务和已有脚本继续走固定文件。新命令用相对链接，共用同一个版本和数据目录。 */
export function prepareCommands(dirs) {
  mkdirSync(dirs.bin, { recursive: true, mode: 0o700 });
  const stable = join(dirs.bin, 'marina');
  const alias = join(dirs.bin, 'ruddan');
  try {
    writeFileSync(stable, renderLauncher(dirs.home), { mode: 0o755, flag: 'wx' });
    chmodSync(stable, 0o755);
  } catch (error) {
    if (error.code !== 'EEXIST' || !lstatSync(stable).isFile()) throw error;
    accessSync(stable, constants.X_OK);
  }
  try {
    symlinkSync('marina', alias);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== 'marina') {
      throw new Error(`命令路径已被占用，未覆盖 ${alias}`);
    }
  }
  return alias;
}

/** 搜索路径上已存在的程序和失效链接均不覆盖。 */
export function linkOnPath(dirs, name, candidates = ['/usr/local/bin', join(homedir(), '.local', 'bin')]) {
  if (name !== 'ruddan' && name !== 'marina') throw new Error('未知的命令名');
  const launcher = join(dirs.bin, name);
  for (const dir of candidates) {
    const link = join(dir, name);
    try {
      if (existsSync(link)) {
        // 已经是我们的链接就什么都不做；是别的东西（别的程序）就让开。
        if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === launcher) return link;
        continue;
      }
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      symlinkSync(launcher, link);
      return link;
    } catch {
      // 这个位置写不了，换下一个。
    }
  }
  return '';
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const dirs = layout(options.home);
  if (!existsSync(join(options.release, 'package.json'))) die(`${options.release} 里没有 package.json，不像一份 Ruddan 的程序副本。`);

  installDependencies(dirs, options.release);
  buildWeb(dirs, options.release, options.allowMissingWeb);
  pruneDevDependencies(dirs, options.release);
  fixNativeHelpers(dirs, options.release);
  prepareTerminal(dirs, options.release);
  const launcher = prepareCommands(dirs);
  switchCurrent(options.release, dirs.current);
  pruneReleases(dirs.releases, options.release);

  for (const dir of [dirs.data, dirs.log, dirs.run]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const linked = options.link ? linkOnPath(dirs, 'ruddan') : '';
  if (options.link) linkOnPath(dirs, 'marina');
  console.log('');
  console.log(`Ruddan 已安装到 ${dirs.home}`);
  console.log(`  程序   ${dirs.current}`);
  console.log(`  数据   ${dirs.data}（数据库、日志、附件都在这里）`);
  console.log('  隐私   默认不上报任何使用数据；诊断相关的开关在设置里，逐项列出，默认全关');
  console.log('  退出   ruddan stop；注册过后台服务的话再执行 ruddan service uninstall');
  console.log('');
  if (linked) console.log(`命令 ruddan 已挂到 ${linked}`);
  else console.log(`把 ${dirs.bin} 加进搜索路径，或者直接运行 ${launcher}`);
  console.log('');

  if (options.start) {
    const run = spawnSync(launcher, [], { stdio: 'inherit' });
    process.exit(run.status ?? 0);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    die(error?.message || String(error));
  }
}
