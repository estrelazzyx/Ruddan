// npm start 同时支持源码克隆和已构建的工作区，安装版由独立启动器负责。
import { existsSync, readdirSync, statSync } from 'node:fs';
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
  const stamp = statSync(entry).mtimeMs;
  return inputs.some(name => changed(join(root, name), stamp));
}

if (needsBuild()) {
  console.log('正在构建 Ruddan 网页…');
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('请在仓库根目录执行 npm ci，再执行 npm start。');
  const result = spawnSync(process.execPath, [npm, 'run', 'build:web'], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
