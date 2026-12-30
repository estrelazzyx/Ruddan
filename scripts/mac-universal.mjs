// Combine local macOS builds. Both the Tauri executable and the bundled service must be universal.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { singleFiles } from '../install/packaging/single/files.mjs';
import { createMacImage } from './mac-image.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const stamp = 'Ruddan-build.json';
const zip = 'Ruddan.app.zip';
const executables = ['MacOS/marina-desktop', 'Resources/marina-engine/marina'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashFile = file => digest(readFileSync(file));
const run = (tool, ...args) => execFileSync('/usr/bin/' + tool, args, { encoding: 'utf8' }).trim();
const verifyApp = app => run('codesign', '--verify', '--deep', '--all-architectures', '--strict', app);

function commonInputs(root) {
  const inputs = new Map();
  const add = (key, file) => {
    if (!lstatSync(file).isFile()) throw new Error('构建清单仅收普通文件 ' + key);
    inputs.set(key, hashFile(file));
  };
  // The two machines have different Node and PTY binaries. Check the complete shared program and Web assets.
  for (const { path, abs } of singleFiles(root, null).entries) {
    if (!/\/node_modules\/node-pty\/(?:prebuilds|build)\//.test(path)) add(path, abs);
  }
  const shell = 'apps/desktop/src-tauri/';
  for (const file of ['package-lock.json', ...['Cargo.toml', 'Cargo.lock', 'build.rs', 'tauri.conf.json'].map(f => shell + f)]) {
    add(file, join(root, file));
  }
  for (const name of ['DesktopNotice', 'Notifier']) {
    const file = 'apps/desktop-macos/Sources/' + name + '.swift';
    add(file, join(root, file));
  }
  for (const dir of ['apps/desktop/ui', ...['src', 'icons', 'permissions', 'capabilities'].map(d => shell + d)]) {
    for (const file of readdirSync(join(root, dir), { recursive: true })) {
      const key = dir + '/' + file;
      if (!lstatSync(join(root, key)).isDirectory()) add(key, join(root, key));
    }
  }
  const sorted = [...inputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return digest(JSON.stringify(sorted));
}

export function writeMacBuildInfo(root, folder, arch = process.arch) {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) throw new Error('需要 macOS 构建目录');
  const info = {
    version: 1, arch, node: process.version, inputs: commonInputs(root),
    desktop: hashFile(join(folder, zip)), engine: hashFile(join(folder, 'ruddan')),
  };
  writeFileSync(join(folder, stamp), JSON.stringify(info, null, 2) + '\n', { flag: 'wx' });
}

function readInput(folder, arch) {
  const manifest = join(folder, 'SHA256SUMS');
  if (!lstatSync(manifest).isFile()) throw new Error('校验清单必须是普通文件');
  const sums = readFileSync(manifest, 'utf8').split(/\r?\n/);
  const verified = new Map();
  for (const file of [stamp, 'ruddan', zip]) {
    const input = join(folder, file);
    if (!lstatSync(input).isFile()) throw new Error('构建产物必须是普通文件 ' + file);
    const hash = hashFile(input);
    const rows = sums.filter(row => row.endsWith('  ' + file));
    if (rows.length !== 1 || rows[0] !== hash + '  ' + file) throw new Error('校验失败 ' + file);
    verified.set(file, hash);
  }
  const info = JSON.parse(readFileSync(join(folder, stamp), 'utf8'));
  if (info.arch !== arch || info.version !== 1 || !/^[0-9a-f]{64}$/.test(info.inputs) ||
      typeof info.node !== 'string' || !/^v\d+\.\d+\.\d+$/.test(info.node) ||
      info.desktop !== verified.get(zip) || info.engine !== verified.get('ruddan')) {
    throw new Error('请使用同一轮生成的应用和命令行程序 ' + arch);
  }
  return info;
}

function unpack(folder, stage, arch, cpu) {
  const dir = join(stage, arch);
  mkdirSync(dir);
  run('ditto', '-x', '-k', join(folder, zip), dir);
  const app = join(dir, 'Ruddan.app');
  verifyApp(app);
  const details = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', app], { encoding: 'utf8' });
  if (details.status !== 0 || !/^Signature=adhoc$/m.test(details.stderr)) {
    throw new Error('本地通用包只接受临时签名的应用，不能替换已有的发行签名。');
  }
  for (const relative of executables) {
    const file = join(app, 'Contents', relative);
    if (!lstatSync(file).isFile() || run('lipo', '-archs', file) !== cpu) throw new Error('架构不符 ' + relative);
  }
  run('cmp', join(folder, 'ruddan'), join(app, 'Contents', executables[1]));
  return app;
}

export function verifyMacPair(dist) {
  const output = join(dist, 'darwin-universal');
  if (existsSync(output)) throw new Error('请先移走已有的通用版目录 ' + output);
  const arm = join(dist, 'darwin-arm64');
  const intel = join(dist, 'darwin-x64');
  const a = readInput(arm, 'arm64');
  const b = readInput(intel, 'x64');
  if (a.node !== b.node || a.inputs !== b.inputs) throw new Error('请用相同的 Node 版本、桌面源码、服务和 Web 资源构建两份应用。');
  return { arm, intel, output };
}

export function buildMacUniversal(dist) {
  if (process.platform !== 'darwin') throw new Error('请在 Mac 上组装通用版');
  const { arm, intel, output } = verifyMacPair(dist);
  const stage = mkdtempSync(join(dist, '.universal-'));
  try {
    const apple = unpack(arm, stage, 'arm64', 'arm64');
    const x64 = unpack(intel, stage, 'x64', 'x86_64');
    const ready = join(stage, 'output');
    mkdirSync(ready);
    for (const key of ['Info.plist', 'Resources/Ruddan.icns']) {
      run('cmp', join(apple, 'Contents', key), join(x64, 'Contents', key));
    }
    const combined = join(stage, 'Ruddan.app');
    run('ditto', apple, combined);
    for (const key of executables) {
      const file = join(combined, 'Contents', key);
      const slice = join(stage, 'slice');
      run('lipo', '-create', join(apple, 'Contents', key), join(x64, 'Contents', key), '-output', file + '.both');
      for (const [app, cpu] of [[apple, 'arm64'], [x64, 'x86_64']]) {
        run('lipo', file + '.both', '-thin', cpu, '-output', slice);
        run('cmp', slice, join(app, 'Contents', key));
        rmSync(slice);
      }
      renameSync(file + '.both', file);
      chmodSync(file, 0o755);
    }
    run('codesign', '--force', '--sign', '-', '--timestamp=none', combined);
    verifyApp(combined);
    run('codesign', '--verify', '--all-architectures', '--strict', join(combined, 'Contents', executables[1]));
    for (const key of executables) run('lipo', join(combined, 'Contents', key), '-verify_arch', 'arm64', 'x86_64');
    createMacImage(combined, join(ready, 'Ruddan.dmg'));
    run('ditto', '-c', '-k', '--keepParent', combined, join(ready, zip));
    const hashes = [zip, 'Ruddan.dmg'].map(name => hashFile(join(ready, name)) + '  ' + name + '\n').join('');
    writeFileSync(join(ready, 'SHA256SUMS'), hashes);
    renameSync(ready, output);
    return output;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 3) throw new Error('用法 node scripts/mac-universal.mjs [dist 目录]');
  const dist = process.argv[2] ? resolve(process.argv[2]) : join(project, 'dist');
  console.log('已生成本机签名的 Mac 通用应用与安装包 ' + buildMacUniversal(dist));
}
