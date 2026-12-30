// Windows 不允许删除运行中的 node.exe。卸载前先核对活动会话，停服后由宿主自己决定能否退出。
import { setTimeout as delay } from 'node:timers/promises';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { isAlive, readPid } from './runtime.mjs';

async function current(paths) {
  const pid = readPid(paths.pidPath);
  if (!isAlive(pid)) return null;
  const client = await connectTerminalHost({ paths });
  if (client.host?.pid !== pid) {
    client.close();
    throw new Error('终端宿主已变化，保留当前安装');
  }
  return client;
}

export async function prepareWindowsRemoval(dataDir, stop) {
  const paths = terminalHostPaths(dataDir);
  const before = await current(paths);
  if (before) {
    try {
      if ((await before.list()).some(session => session.alive)) {
        throw new Error('仍有终端在运行，请先在应用里结束终端，再卸载');
      }
    } finally { before.close(); }
  }
  await stop();
  // 停服期间可能有新会话，不能把之前的空列表当成关闭宿主的授权。
  const after = await current(paths);
  if (!after) return;
  const pid = after.host.pid;
  try {
    if (!await after.shutdownIfIdle()) throw new Error('终端宿主仍在使用，保留当前安装');
  } finally { after.close(); }
  const deadline = Date.now() + 5000;
  while (isAlive(pid) && Date.now() < deadline) await delay(50);
  if (isAlive(pid)) throw new Error('等待终端宿主退出超时，保留当前安装');
}
