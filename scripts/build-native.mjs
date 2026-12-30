// Build one native target for the current machine. Use the existing single-file
// packager and platform entry points so the embedded server matches the CLI.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSingle } from '../install/packaging/single/build.mjs';
import { createMacImage } from './mac-image.mjs';
import { writeMacBuildInfo } from './mac-universal.mjs';

const { values } = parseArgs({ options: { standalone: { type: 'boolean' } } });
const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = join(root, 'apps/desktop');
const mac = process.platform === 'darwin';
const win = process.platform === 'win32';
const platform = process.platform + '-' + process.arch;
const out = join(root, 'dist', platform);
const command = (bin, args, cwd = root, env = process.env) =>
  execFileSync(bin, args, { cwd, env, stdio: 'inherit' });

function zipApp(app, file) {
  if (spawnSync('codesign', ['--verify', '--deep', '--strict', app]).status !== 0) {
    if (process.env.APPLE_SIGNING_IDENTITY) throw new Error('请核对桌面签名。');
    command('codesign', ['--force', '--sign', '-', '--timestamp=none', app]);
  }
  command('codesign', ['--verify', '--deep', '--strict', app]);
  command('ditto', ['-c', '-k', '--keepParent', app, file]);
}

function buildDesktop(engine, stage) {
  const bundle = mac ? 'app' : win ? 'nsis' : 'deb';
  // Use a fixed target directory per host, including when Cargo is configured externally.
  const target = resolve(process.env.CARGO_TARGET_DIR || join(desktop, 'src-tauri/target'));
  const environment = { ...process.env, CARGO_TARGET_DIR: target };
  if (win) {
    command(process.execPath, ['scripts/windows.mjs'], desktop, { ...environment, RUDDAN_BUILD_ENGINE: engine });
  } else {
    const cli = createRequire(join(desktop, 'package.json')).resolve('@tauri-apps/cli/tauri.js');
    const config = JSON.stringify({ bundle: { resources: { [engine]: 'marina-engine/marina' } } });
    command(process.execPath, [cli, 'build', '--config', config, '--bundles', bundle], desktop, environment);
  }
  const artifacts = join(target, process.env.CARGO_BUILD_TARGET || '', 'release/bundle');
  if (mac) {
    const app = join(artifacts, 'macos/Ruddan.app');
    zipApp(app, join(stage, 'Ruddan.app.zip'));
    createMacImage(app, join(stage, 'Ruddan.dmg'));
    writeMacBuildInfo(root, stage);
    const swift = join(stage, 'Ruddan.app');
    command('sh', ['apps/desktop-macos/build.sh', swift]);
    zipApp(swift, join(stage, 'Ruddan-WebKit.app.zip'));
    rmSync(swift, { recursive: true, force: true });
    return;
  }
  const directory = join(artifacts, bundle);
  const extension = win ? '.exe' : '.deb';
  const files = readdirSync(directory).filter(file => file.startsWith('Ruddan') && file.endsWith(extension));
  if (files.length !== 1) throw new Error('请核对安装包目录，未找到唯一的 Ruddan 安装包 ' + directory);
  copyFileSync(join(directory, files[0]), join(stage, win ? 'Ruddan-setup.exe' : 'Ruddan.deb'));
}

mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(out, '.build-'));
try {
  const engine = join(stage, win ? 'ruddan.exe' : 'ruddan');
  if (win) command('go', ['mod', 'download'], join(root, 'install/packaging/windows/launcher'));
  buildSingle({ out: engine });
  if (!values.standalone) buildDesktop(engine, stage);
  const files = readdirSync(stage).sort();
  const hashes = files.map(name =>
    createHash('sha256').update(readFileSync(join(stage, name))).digest('hex') + '  ' + name + '\n',
  ).join('');
  const manifest = values.standalone ? 'SHA256SUMS-standalone' : 'SHA256SUMS';
  writeFileSync(join(stage, manifest), hashes);
  for (const name of [...files, manifest]) renameSync(join(stage, name), join(out, name));
  console.log('Ruddan ' + platform + ' 产物位于 ' + out + '\n' + hashes);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
