/**
 * 桌面壳要带走的那个「装好的 Ruddan」长什么样。
 *
 * 桌面壳自己不构建 Node、不装依赖：**它消费一份已经装好的 Ruddan 根目录**（怎么装在 install/ 里，归打包那一块管）。
 * 这里只做一件事：**核对**这份根目录齐不齐，并给出要进应用包的清单。
 * 缺了运行时必须的东西就一条条列出来，不让一个起不来的应用被打出去。
 *
 * 目录约定与 install/lib/paths.mjs 的 layout() 相同：
 *
 *   <根>/runtime/node/bin/node             私有的 Node 运行时（用户不需要预装，FR-INS-09）
 *   <根>/bin/marina                        启动器。服务端一律从这里启动（FR-ENV-11）
 *   <根>/app/current/                      当前的程序副本（服务端、Web 界面、命令行、各个包、生产依赖）
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export interface SidecarEntry {
  /** 相对于 Ruddan 根目录的路径。目录以 / 结尾。 */
  path: string;
  /** 它是什么，给打包的人看。 */
  reason: string;
  /** 缺了应用就起不来。 */
  required: boolean;
}

/** 要进应用包的东西。清单是公开的，打包脚本照着它复制。 */
export const SIDECAR_ENTRIES: readonly SidecarEntry[] = [
  { path: 'runtime/node/', reason: '私有的 Node 运行时', required: true },
  { path: 'bin/marina', reason: '启动器；服务端由它在前台运行', required: true },
  { path: 'app/current/package.json', reason: '工作区清单：解析 @marina/* 的包都靠它', required: true },
  { path: 'app/current/apps/server/', reason: '服务端', required: true },
  { path: 'app/current/apps/web/dist/', reason: '构建好的 Web 界面', required: true },
  { path: 'app/current/apps/cli/', reason: '命令行', required: false },
  { path: 'app/current/packages/', reason: '各个 @marina/* 包的源码', required: true },
  { path: 'app/current/install/', reason: '启动器自己的库（launcher、paths、runtime）', required: true },
  { path: 'app/current/apps/desktop/', reason: '桌面壳自己的脚本，首次运行时用它把应用包里的 Ruddan 装到用户的安装根目录', required: false },
  { path: 'app/current/node_modules/', reason: '生产依赖：剪掉开发依赖之后剩下的，含原生模块', required: true },
];

export interface SidecarCheck {
  ok: boolean;
  /** 缺了的必须项。每一条是一句说得清的原因。 */
  missing: string[];
  /** 不影响启动，但打包的人要知道。 */
  warnings: string[];
  /** 要进应用包的东西。 */
  entries: SidecarEntry[];
}

export interface SidecarOptions {
  /** Ruddan 根目录。 */
  home: string;
  /** 目标平台。默认是当前这台。只影响 Node 可执行文件的名字。 */
  platform?: NodeJS.Platform;
}

/** 读一份 package.json 里列出的生产依赖。读不了返回 null（交给调用方决定是警告还是错误）。 */
function dependenciesOf(path: string): string[] | null {
  if (!existsSync(path)) return null;
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as { dependencies?: unknown };
    return typeof manifest.dependencies === 'object' && manifest.dependencies !== null ? Object.keys(manifest.dependencies) : [];
  } catch {
    return null;
  }
}

/** 递归找 .node 文件，最多往下四层，不进更深的 node_modules。 */
function findNativeModules(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string, depth: number): void => {
    if (depth > 4) return;
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(current, name);
      if (name.endsWith('.node')) {
        found.push(full);
        continue;
      }
      if (name === 'node_modules') continue;
      try {
        if (statSync(full).isDirectory()) walk(full, depth + 1);
      } catch {
        // 读不了的目录跳过。
      }
    }
  };
  walk(directory, 0);
  return found;
}

/**
 * 核对一份 Ruddan 根目录能不能给桌面壳当 sidecar。只读，不改任何东西。
 * 工作区包（@marina/*）在 node_modules 里是指向 packages/ 的链接：链接本身没问题，
 * 但**指向开发机绝对路径**的链接带到别的机器上就断了，所以单独查。
 */
export function checkSidecar(options: SidecarOptions): SidecarCheck {
  const home = options.home;
  const windows = (options.platform ?? process.platform) === 'win32';
  const at = (...parts: string[]): string => join(home, ...parts);
  const has = (relative: string): boolean => existsSync(at(relative));
  const isDirectory = (relative: string): boolean => {
    try {
      return statSync(at(relative)).isDirectory();
    } catch {
      return false;
    }
  };
  const missing: string[] = [];
  const warnings: string[] = [];

  for (const entry of SIDECAR_ENTRIES) {
    const present = entry.path.endsWith('/') ? isDirectory(entry.path) : has(entry.path);
    if (present) continue;
    const line = `${entry.path}（${entry.reason}）`;
    if (entry.required) missing.push(line);
    else warnings.push(`没有 ${line}：应用起得来，但那部分功能用不了`);
  }

  // 目录在，不代表里面的东西能用。下面几条查的都是「目录在、要的文件不在」。
  const nodeRelative = windows ? 'runtime/node/bin/node.exe' : 'runtime/node/bin/node';
  if (isDirectory('runtime/node') && !has(nodeRelative)) missing.push(`${nodeRelative}（Node 可执行文件本身）`);
  // POSIX 上执行权限可能在上传、解压、复制时丢；丢了服务端起不来。Windows 没有这回事。
  if (!windows) {
    for (const relative of [nodeRelative, 'bin/marina']) {
      try {
        if (existsSync(at(relative)) && (statSync(at(relative)).mode & 0o111) === 0) missing.push(`${relative} 不可执行：打包时丢了执行权限`);
      } catch {
        // 存在性上面查过了。
      }
    }
  }
  if (isDirectory('app/current/apps/server') && !has('app/current/apps/server/src/main.ts')) {
    missing.push('app/current/apps/server/src/main.ts（服务端入口）');
  }
  if (isDirectory('app/current/install') && !has('app/current/install/lib/launcher.mjs')) {
    missing.push('app/current/install/lib/launcher.mjs（启动器的实现；bin/marina 只是它的壳）');
  }
  if (isDirectory('app/current/packages') && !has('app/current/packages/contracts/src/index.ts')) {
    missing.push('app/current/packages/contracts/src/index.ts（各包都从它读类型与方法名）');
  }

  // 生产依赖：根清单与服务端清单里列的每一个都要在。可能被提到了根 node_modules，也可能留在 apps/server 自己的下面。
  if (isDirectory('app/current/node_modules')) {
    for (const [manifest, local] of [
      ['app/current/package.json', 'app/current'],
      ['app/current/apps/server/package.json', 'app/current/apps/server'],
    ] as const) {
      const names = dependenciesOf(at(manifest));
      if (names === null) {
        warnings.push(`读不到 ${manifest}：没法核对它列的生产依赖装没装`);
        continue;
      }
      for (const name of names) {
        if (!has(`app/current/node_modules/${name}/package.json`) && !has(`${local}/node_modules/${name}/package.json`)) {
          missing.push(`${name}（${manifest} 列的生产依赖，两处 node_modules 里都没有）`);
        }
      }
    }
  }

  // 工作区包的链接：相对的没问题；指向绝对路径的，换一台机器就断了。
  const scoped = at('app', 'current', 'node_modules', '@marina');
  if (isDirectory('app/current/node_modules/@marina')) {
    let names: string[] = [];
    try {
      names = readdirSync(scoped);
    } catch {
      names = [];
    }
    for (const name of names) {
      const link = join(scoped, name);
      try {
        if (!lstatSync(link).isSymbolicLink()) continue;
        const target = readlinkSync(link);
        if (isAbsolute(target)) {
          warnings.push(`node_modules/@marina/${name} 指向绝对路径 ${target}：换一台机器就断了。打包前重新用相对链接装一次`);
        }
      } catch {
        // 读不了的跳过。
      }
    }
  }

  // 原生模块是按平台编出来的：node-pty 在，但里面没有编译好的 .node，应用起得来、伪终端起不来。
  if (isDirectory('app/current/node_modules/node-pty') && findNativeModules(at('app', 'current', 'node_modules', 'node-pty')).length === 0) {
    warnings.push('node-pty 里没有编译好的原生模块（.node 文件）：伪终端起不来。要在目标平台上装依赖，或者带上预编译的二进制');
  }

  return { ok: missing.length === 0, missing, warnings, entries: [...SIDECAR_ENTRIES] };
}
