import { chmodSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { IPtyForkOptions } from 'node-pty';

const load = createRequire(import.meta.url);

// macOS 上，启动器偶尔已经分配了伪终端，却没有取得控制终端。此时 Ctrl-C 只有回显。
// 正常情况只做一次打开检查。缺失时只允许重新打开和 fd 0 相同的设备，失败则中止。
// 固定脚本不读取用户启动文件，不拼接命令。exec 保持宿主跟踪的 pid 和原参数。
const attach = `if ! true 2>/dev/null </dev/tty; then
  _ruddan_tty=$(/usr/bin/tty) || exit 125
  case "$_ruddan_tty" in /dev/ttys[0-9]*) ;; *) exit 125 ;; esac
  [ "$_ruddan_tty" -ef /dev/fd/0 ] || exit 125
  exec 3<"$_ruddan_tty"
  exec 3<&-
  unset _ruddan_tty
  true </dev/tty || exit 125
fi
exec -- "$@"`;

export function ptyCommand(file: string, args: string[], platform = process.platform) {
  return platform === 'darwin'
    ? { file: '/bin/sh', args: ['-p', '-c', attach, 'ruddan-tty', file, ...args] }
    : { file, args };
}

function ensureHelper(): void {
  if (process.platform === 'win32') return;
  try {
    // node-pty 1.1.0 预编译包里的启动器可能缺少执行位。
    const dir = dirname(load.resolve('node-pty'));
    const helper = join(dir, '..', 'prebuilds', process.platform + '-' + process.arch, 'spawn-helper');
    if (existsSync(helper) && (statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
  } catch {
    // 原生模块自行报告启动失败。
  }
}

export function spawnPty(file: string, args: string[], options: IPtyForkOptions) {
  ensureHelper();
  const { spawn } = load('node-pty') as typeof import('node-pty');
  const command = ptyCommand(file, args);
  return spawn(command.file, command.args, options);
}
