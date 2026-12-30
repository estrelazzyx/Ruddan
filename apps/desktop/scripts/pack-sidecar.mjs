#!/usr/bin/env node
// 把一份装好的 Ruddan 根目录核对一遍，按需复制成桌面壳要带的 sidecar。
//
//   node apps/desktop/scripts/pack-sidecar.mjs --home <装好的 Ruddan 根目录> [--out <暂存目录>] [--platform darwin|linux|win32]
//
// 默认只核对并打印结果（不写任何东西）。给了 --out 才真的复制到 <out>/marina-home/，并在旁边写一份清单 manifest.json
// （每个文件的大小、权限、SHA-256；链接记它指向哪里）。复制保留执行权限与相对链接。
//
// 它不构建 Node、不装依赖：那份根目录由 install/ 那一套准备（npm install、构建界面、剪掉开发依赖）。
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkSidecar } from '../src/sidecar.ts';

function parse(argv) {
  const options = { home: '', out: '', platform: process.platform };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if ((flag === '--home' || flag === '--out' || flag === '--platform') && value !== undefined) {
      options[flag.slice(2)] = value;
      i += 1;
    } else if (flag === '--help' || flag === '-h') {
      options.help = true;
    } else {
      throw new Error(`不认识的参数：${flag}`);
    }
  }
  if (options.help) return options;
  if (options.home === '') throw new Error('要用 --home 给出装好的 Ruddan 根目录');
  if (!['darwin', 'linux', 'win32'].includes(options.platform)) throw new Error(`--platform 只能是 darwin、linux 或 win32，不是 ${options.platform}`);
  return options;
}

const HELP = `用法：pack-sidecar.mjs --home <装好的 Ruddan 根目录> [--out <暂存目录>] [--platform darwin|linux|win32]

不给 --out 时只核对、不写任何东西。`;

/** 列出一棵树里的所有条目：文件（带大小、权限、SHA-256）与链接（带目标）。 */
function inventory(root) {
  const files = [];
  const links = [];
  const walk = (relative) => {
    const full = join(root, relative);
    const stats = lstatSync(full);
    if (stats.isSymbolicLink()) {
      links.push({ path: relative, target: readlinkSync(full) });
      return;
    }
    if (stats.isDirectory()) {
      for (const name of readdirSync(full).sort()) walk(relative === '' ? name : `${relative}/${name}`);
      return;
    }
    if (!stats.isFile()) return;
    files.push({
      path: relative,
      size: stats.size,
      mode: (stats.mode & 0o777).toString(8).padStart(3, '0'),
      sha256: createHash('sha256').update(readFileSync(full)).digest('hex'),
    });
  };
  walk('');
  return { files, links };
}

function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return 0;
  }
  const check = checkSidecar({ home: options.home, platform: options.platform });
  console.log(`Ruddan 根目录  ${options.home}`);
  console.log(`目标平台      ${options.platform}`);
  console.log(check.ok ? '核对结果      齐全，可以打包' : `核对结果      缺 ${check.missing.length} 样必须的东西，不能打包`);
  for (const line of check.missing) console.log(`  缺  ${line}`);
  for (const line of check.warnings) console.log(`  注意  ${line}`);
  if (!check.ok) return 1;
  if (options.out === '') {
    console.log('\n要进应用包的东西（这只是核对，没有复制；复制要加 --out）：');
    for (const entry of check.entries) console.log(`  ${entry.required ? '必须  ' : '可选  '}${entry.path}  ${entry.reason}`);
    return 0;
  }

  const staging = join(options.out, 'marina-home');
  mkdirSync(staging, { recursive: true });
  for (const entry of check.entries) {
    cpSync(join(options.home, entry.path), join(staging, entry.path), { recursive: true, verbatimSymlinks: true });
  }
  const { files, links } = inventory(staging);
  const manifest = {
    format: 'marina-desktop-sidecar',
    version: 1,
    platform: options.platform,
    createdAt: new Date().toISOString(),
    entries: check.entries,
    files,
    links,
  };
  writeFileSync(join(options.out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  console.log(`\n已复制到 ${staging}：${files.length} 个文件，${(bytes / 1024 / 1024).toFixed(1)} MB，${links.length} 个链接。清单在 manifest.json`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`pack-sidecar: ${error?.message || String(error)}\n\n${HELP}`);
    process.exitCode = 2;
  }
}
