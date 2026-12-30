/**
 * 首次运行：把应用包里带的那份 Ruddan 装到用户的安装根目录
 * （FR-RMT-02 桌面应用内嵌服务端；FR-ENV-03 与命令行启动的服务端共用同一份数据目录）。
 *
 * 应用包里带的是一份**已经装好**的 Ruddan（私有 Node、程序副本、生产依赖），所以这里不跑 npm、不联网，只是复制。
 * 装到用户的主目录去，而不是从应用包里直接运行：应用更新时会替换整个应用包，正在运行的文件不能在那里
 * （FR-ENV-11 讲的就是这件事：启动器必须放在一份更新器不会替换的地方）。
 *
 * 五条规矩：
 * - **数据目录一个字节都不碰。** 只建目录，不读、不写、不删 data/ 里的东西。
 * - **启动器只在没有的时候写。** 已经有一份就不动它（可能是用户自己装的，或者后台服务正指着它）。
 * - **不降级。** 用户装的版本比应用包里的新（或一样）就不换程序副本。
 * - **`app/current` 是个真实目录时不碰它。** 那是开发时的仓库布局，不是「当前版本」这个链接。
 * - 换程序副本是原子的：先复制到旁边的临时目录，再改名，最后换链接。中途失败不会留下一个「半截的当前版本」。
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkSidecar } from './sidecar.ts';

export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallError';
  }
}

export interface InstallReport {
  home: string;
  /** 应用包里那份的版本。 */
  version: string;
  /** 这次装上的程序副本目录；没有换（已有同样或更新的、或者是开发布局）是 null。 */
  release: string | null;
  runtimeInstalled: boolean;
  /** 启动器是这次写的，还是原来就有。 */
  launcher: 'written' | 'kept';
  /** 保留了什么没动，以及为什么。 */
  kept: string[];
}

export interface InstallOptions {
  /** 应用包里那份 Ruddan 的根目录。 */
  from: string;
  /** 用户的安装根目录。 */
  home: string;
}

/** 比较两个点分数字的版本号：负数、0、正数。比不了的段当 0。 */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string): number[] => value.split('.').map((piece) => Number.parseInt(piece, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

function versionOf(release: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(release, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof manifest.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

type CurrentState = { kind: 'absent' } | { kind: 'link' | 'directory'; version: string | null };

function currentState(current: string): CurrentState {
  try {
    const stats = lstatSync(current);
    return { kind: stats.isSymbolicLink() ? 'link' : 'directory', version: versionOf(current) };
  } catch {
    return { kind: 'absent' };
  }
}

/**
 * 启动器的内容与命令行安装器生成的完全一样：直接用它那个函数（install.mjs 的 renderLauncher），不另写一份，
 * 免得两边的写法慢慢对不上。应用包里没有它，就不写启动器，如实报错。
 */
async function renderLauncher(from: string, home: string): Promise<string> {
  const modulePath = join(from, 'app', 'current', 'install', 'install.mjs');
  if (!existsSync(modulePath)) throw new InstallError('应用包里那份 Ruddan 没有 install/install.mjs，生成不了启动器。没有安装');
  let installer: { renderLauncher?: unknown };
  try {
    installer = (await import(pathToFileURL(modulePath).href)) as { renderLauncher?: unknown };
  } catch (error) {
    throw new InstallError(`读不了应用包里的 install/install.mjs：${error instanceof Error ? error.message : String(error)}。没有安装`);
  }
  if (typeof installer.renderLauncher !== 'function') throw new InstallError('应用包里的 install/install.mjs 没有 renderLauncher。没有安装');
  return (installer.renderLauncher as (home: string) => string)(home);
}

export async function installFromBundle(options: InstallOptions): Promise<InstallReport> {
  const { from, home } = options;
  if (process.platform === 'win32') {
    throw new InstallError('Windows 上的安装器还没有定下启动器与后台服务的写法，桌面壳在这一步没有实现。请先用命令行的安装方式');
  }
  // 带的东西齐不齐先核对：缺了就别装一半。
  const check = checkSidecar({ home: from });
  if (!check.ok) throw new InstallError(`应用包里带的 Ruddan 不完整，没有安装。缺：${check.missing.join('；')}`);
  const version = versionOf(join(from, 'app', 'current'));
  if (version === null) throw new InstallError('应用包里那份 Ruddan 的 package.json 没有版本号，没有安装');

  // 启动器要现写的话，先把内容准备好：生成不了就在动任何东西之前停下，不留装了一半的状态。
  const launcherPath = join(home, 'bin', 'marina');
  const launcherText = existsSync(launcherPath) ? null : await renderLauncher(from, home);

  const kept: string[] = [];
  // 状态目录只建不碰。权限收紧到本人。
  for (const name of ['app/releases', 'bin', 'data', 'log', 'run']) {
    mkdirSync(join(home, ...name.split('/')), { recursive: true, mode: 0o700 });
  }

  // ---------- 程序副本 ----------
  const id = `desktop-${version}`;
  const target = join(home, 'app', 'releases', id);
  const current = join(home, 'app', 'current');
  const state = currentState(current);
  let release: string | null = null;
  if (state.kind === 'directory') {
    kept.push('app/current 是一个真实目录，不是「当前版本」链接（开发时直接用仓库的布局）：没有碰它');
  } else if (state.kind === 'link' && state.version !== null && compareVersions(state.version, version) >= 0) {
    kept.push(`app/current 已经是 ${state.version}（应用包里是 ${version}）：不降级，也不重复装`);
  } else {
    // 先复制到旁边，成功后再改名，最后换链接。中途失败不会留下一个「半截的当前版本」。
    const staging = join(home, 'app', 'releases', `.${id}.tmp-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    cpSync(join(from, 'app', 'current'), staging, { recursive: true, verbatimSymlinks: true });
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    const temporary = `${current}.tmp-${process.pid}`;
    rmSync(temporary, { force: true });
    // 相对链接：整个安装根目录搬走也还连得上（与安装器的 switchCurrent 做法一致）。
    symlinkSync(join('releases', id), temporary);
    renameSync(temporary, current);
    release = target;
  }

  // ---------- 私有的 Node 运行时 ----------
  let runtimeInstalled = false;
  const node = join(home, 'runtime', 'node', 'bin', 'node');
  if (existsSync(node)) {
    kept.push('runtime（已经有一份私有的 Node 运行时）：没有替换，正在运行的服务端可能正用它');
  } else {
    const staging = join(home, `runtime.tmp-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    cpSync(join(from, 'runtime'), staging, { recursive: true });
    rmSync(join(home, 'runtime'), { recursive: true, force: true });
    renameSync(staging, join(home, 'runtime'));
    runtimeInstalled = true;
  }

  // ---------- 启动器 ----------
  let launcher: 'written' | 'kept' = 'kept';
  if (launcherText === null) {
    kept.push('bin 里的启动器：已经有一份，没有动它（后台服务可能正指着它，FR-ENV-11）');
  } else {
    const temporary = `${launcherPath}.tmp-${process.pid}`;
    writeFileSync(temporary, launcherText, { mode: 0o755 });
    renameSync(temporary, launcherPath);
    launcher = 'written';
  }

  const alias = join(home, 'bin', 'ruddan');
  try {
    symlinkSync('marina', alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== 'marina') {
      kept.push('bin/ruddan 已被占用，保留原文件。当前安装可用 bin/marina 启动。');
    }
  }
  return { home, version, release, runtimeInstalled, launcher, kept };
}
