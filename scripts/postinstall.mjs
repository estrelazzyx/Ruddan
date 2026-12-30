import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

// node-pty 的预编译包里，spawn-helper 没有可执行位。没有它，伪终端起不来
// （报 posix_spawnp failed）。
//
// PTY 驱动现在会在第一次启动时自己补这个位（见 packages/provider-pty），
// 所以这个脚本只是兜底：比如你想在启动服务之前就把环境修好。
const require = createRequire(import.meta.url);
let packageDir;
try {
  // 包的 exports 里没有 ./package.json，所以从入口文件反推包目录。
  packageDir = join(dirname(require.resolve('node-pty')), '..');
} catch {
  console.log('[postinstall] 没有安装 node-pty，跳过');
  process.exit(0);
}

const prebuilds = join(packageDir, 'prebuilds');
if (existsSync(prebuilds)) {
  for (const entry of readdirSync(prebuilds, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('win32')) continue;
    const helper = join(prebuilds, entry.name, 'spawn-helper');
    if (existsSync(helper)) {
      chmodSync(helper, 0o755);
      console.log(`[postinstall] chmod +x ${helper}`);
    }
  }
}
