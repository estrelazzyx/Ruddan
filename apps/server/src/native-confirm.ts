import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RpcError } from '@marina/contracts';

// 本机回环连接也可能来自程序。必须由服务端另起系统确认窗口，RPC 不能自行传入确认结果。
export async function confirmOnDesktop(message: string, action: string) {
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'linux') throw new RpcError('unsupported', '当前系统不支持本机确认');
  const script = [
    'on run argv',
    'set choice to display dialog (item 1 of argv) with title "Ruddan" buttons {"取消", (item 2 of argv)} default button 1 giving up after 60',
    'if gave up of choice then return "no"',
    'return button returned of choice',
    'end run',
  ].join('\n');
  try {
    const result = await promisify(execFile)(mac ? '/usr/bin/osascript' : '/usr/bin/zenity',
      mac ? ['-e', script, message, action] : ['--question', '--no-markup', '--default-cancel', '--timeout=60',
        '--title=Ruddan', '--ok-label=' + action, '--cancel-label=取消', '--text=' + message],
      { cwd: '/', timeout: 65000, maxBuffer: 4096, encoding: 'utf8' });
    return !mac || result.stdout.trim() === action;
  } catch (err) {
    if (!mac && (err as { code?: number }).code === 1) return false;
    throw new RpcError('unavailable', '未能取得系统确认。请在本机桌面操作，Linux 需要 Zenity。未提交请求。');
  }
}
