import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { architecture } from '../../../install/packaging/windows/portable.mjs';

const root = resolve(import.meta.dirname, '..');

// webview2-com-sys 在 MSVC 上静态链接，在 GNU 上将 DLL 放在构建目录。
// 安装器只带资源清单中的文件，因此要从 Cargo 锁定的同一份依赖中显式选取。
export function windowsResources(target, arch, metadata, read = readFileSync) {
  const parsed = /^(x86_64|aarch64)-pc-windows-(msvc|gnu|gnullvm)$/.exec(target);
  if (!parsed) throw new Error('只支持 Windows 的 x64 和 ARM64 桌面程序');
  if ((parsed[1] === 'x86_64' ? 'x64' : 'arm64') !== arch) throw new Error('内嵌服务和桌面程序的目标架构不同');
  if (parsed[2] === 'msvc') return {};
  const crates = metadata().packages.filter(pkg => pkg.name === 'webview2-com-sys');
  if (crates.length !== 1) throw new Error('无法确定 WebView2 加载器对应的 Rust 依赖');
  const dll = join(dirname(crates[0].manifest_path), arch, 'WebView2Loader.dll');
  if (architecture(read(dll)) !== arch) throw new Error('WebView2 加载器与桌面程序架构不同');
  return { [dll]: 'WebView2Loader.dll' };
}

function build(args) {
  const options = parseArgs({ args, strict: false, options: { target: { type: 'string', short: 't' } } });
  const target = options.values.target || process.env.CARGO_BUILD_TARGET ||
    execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)/m)?.[1];
  if (!options.values.target && process.env.CARGO_BUILD_TARGET) args = [...args, '--target', target];
  const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.windows-single.conf.json'), 'utf8'));
  const engine = process.env.RUDDAN_BUILD_ENGINE;
  if (engine) config.bundle.resources = { [resolve(engine)]: 'marina-engine/marina.exe' };
  const arch = architecture(readFileSync(engine ? resolve(engine) : join(root, 'resources/marina.exe')));
  const resources = windowsResources(target, arch, () => JSON.parse(execFileSync('cargo', [
    'metadata', '--locked', '--filter-platform', target, '--format-version=1',
  ], { cwd: join(root, 'src-tauri'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })));
  Object.assign(config.bundle.resources, resources);
  const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
  const tauri = (...params) => execFileSync(process.execPath, [cli, ...params], { cwd: root, stdio: 'inherit' });
  tauri('icon', 'src-tauri/icons/icon.png', '--output', 'resources/windows-icons');
  tauri('build', '--config', JSON.stringify(config), '--bundles', 'nsis', ...args);
}

if (import.meta.main) build(process.argv.slice(2));
