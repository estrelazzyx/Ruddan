// npm start 同时支持源码克隆和已构建的工作区，安装版由独立启动器负责。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = join(root, 'apps/web/dist/index.html');
const inputs = [
  'apps/web/src', 'apps/web/public', 'apps/web/index.html', 'apps/web/vite.config.ts',
  'apps/web/offline-worker.js', 'packages/ui/src', 'packages/contracts/src', 'package-lock.json',
];

function changed(path, stamp) {
  const stat = statSync(path);
  if (stat.mtimeMs > stamp) return true;
  if (!stat.isDirectory()) return false;
  return readdirSync(path, { withFileTypes: true }).some(file =>
    !file.isSymbolicLink() && changed(join(path, file.name), stamp));
}

function needsBuild() {
  if (!existsSync(entry) || !existsSync(join(root, 'apps/web/dist/marina-sw.js'))) return true;
  for (const [, file] of readFileSync(entry, 'utf8').matchAll(/(?:src|href)="\/(assets\/[\w.-]+)"/g)) {
    if (!existsSync(join(root, 'apps/web/dist', file))) return true;
  }
  const stamp = statSync(entry).mtimeMs;
  return inputs.some(name => changed(join(root, name), stamp));
}

function npmRun(...args) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('请在仓库根目录执行 npm start。');
  const result = spawnSync(process.execPath, [npm, ...args], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 2)) {
  console.error('Ruddan 需要 Node.js 24.2 或更高版本。推荐使用 Node.js 24.24.0。');
  process.exit(1);
}
if (!existsSync(join(root, 'node_modules'))) {
  console.log('首次启动，正在根据 package-lock.json 安装依赖…');
  npmRun('ci', '--include=dev', '--no-audit', '--no-fund');
}
if (!['@marina/contracts', 'vite', 'node-pty', 'ws'].every(name =>
  existsSync(join(root, 'node_modules', name, 'package.json')))) {
  console.error('依赖不完整，请在仓库根目录执行 npm ci --include=dev，再运行 npm start。');
  process.exit(1);
}
if (needsBuild()) {
  console.log('正在构建 Ruddan 网页…');
  npmRun('run', 'build:web');
}
