import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import type { ListeningPort, SessionPorts } from './types.ts';

/**
 * 端口发现（FR-TRM-05）：列出某个终端会话里正在监听的本地 TCP 端口。
 *
 * “终端里”指的是会话领头进程（shell 或智能体）及其后代进程。它们在监听的端口，多半就是用户想点开看的
 * 开发服务器或智能体自己起的服务。脱离了这棵进程树的东西（守护进程化之后换了会话）不算在内。
 *
 * 做法是两条命令：ps 取整棵进程树，lsof 取所有在监听的 TCP 套接字，然后取交集。
 * macOS 上实测过；Linux 需要装 procps 的 ps 和 lsof，没有条件在本机验证。
 */

export type RunCommand = (file: string, args: readonly string[]) => Promise<string>;

const COMMAND_TIMEOUT_MS = 5000;

function defaultRun(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      // 一条结果都没有时 lsof 以状态 1 结束。这不是故障，就是没有在监听的端口。
      if (error && (error as { code?: unknown }).code !== 1) {
        reject(error);
        return;
      }
      resolve(stdout ?? '');
    });
  });
}

export async function listSessionPorts(
  input: { sessionId: string; leaderPid: number },
  run: RunCommand = defaultRun,
): Promise<SessionPorts> {
  const { sessionId, leaderPid } = input;
  if (!Number.isInteger(leaderPid) || leaderPid <= 0) {
    return { sessionId, ports: [], unavailable: '这个会话没有可查的领头进程' };
  }
  try {
    const [tree, sockets] = await Promise.all([
      run('ps', ['-axo', 'pid=,ppid=,comm=']),
      run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']),
    ]);
    const family = descendants(parseProcessTree(tree), leaderPid);
    const ports = parseListeners(sockets)
      .filter((listener) => family.has(listener.pid))
      .map((listener) => ({ ...listener, processName: family.get(listener.pid) ?? '?' }))
      .sort((left, right) => left.port - right.port || left.pid - right.pid);
    return { sessionId, ports, unavailable: null };
  } catch (error) {
    return {
      sessionId,
      ports: [],
      unavailable: `查不到监听端口：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 解析 `ps -axo pid=,ppid=,comm=` 的输出。程序名可能带空格，所以只切前两段。 */
export function parseProcessTree(output: string): Map<number, { ppid: number; name: string }> {
  const processes = new Map<number, { ppid: number; name: string }>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    processes.set(pid, { ppid, name: programName(match[3] ?? '') });
  }
  return processes;
}

/** macOS 的 comm 给的是完整路径，Linux 只给程序名。统一成程序名。 */
function programName(value: string): string {
  const trimmed = value.trim();
  return trimmed.includes('/') ? basename(trimmed) : trimmed;
}

/** 领头进程自己，加上它的全部后代。 */
export function descendants(processes: Map<number, { ppid: number; name: string }>, leaderPid: number): Map<number, string> {
  const children = new Map<number, number[]>();
  for (const [pid, info] of processes) {
    const list = children.get(info.ppid) ?? [];
    list.push(pid);
    children.set(info.ppid, list);
  }
  const family = new Map<number, string>();
  const queue = [leaderPid];
  while (queue.length > 0) {
    const pid = queue.pop();
    if (pid === undefined || family.has(pid)) continue;
    family.set(pid, processes.get(pid)?.name ?? '?');
    queue.push(...(children.get(pid) ?? []));
  }
  return family;
}

/** 解析 `lsof -nP -iTCP -sTCP:LISTEN -Fpn` 的输出。 */
export function parseListeners(output: string): ListeningPort[] {
  const listeners: ListeningPort[] = [];
  let pid = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1));
      continue;
    }
    if (!line.startsWith('n') || pid <= 0) continue;
    const address = parseAddress(line.slice(1));
    if (address === null) continue;
    // security-allow(public-bind): 这里不监听任何端口，只是认出别的进程监听了所有网卡，好如实标出来
    const allInterfaces = address.host === '*' || address.host === '::' || address.host === '0.0.0.0';
    listeners.push({
      port: address.port,
      host: address.host,
      pid,
      processName: '',
      url: allInterfaces ? `http://localhost:${address.port}` : `http://${address.host.includes(':') ? `[${address.host}]` : address.host}:${address.port}`,
      allInterfaces,
    });
  }
  return listeners;
}

// security-allow(public-bind): 下面举的是 lsof 输出里地址的几种写法；这个函数只解析字符串，不监听端口
/** `127.0.0.1:3000`、`*:5432`、`[::1]:8080`、`[::]:4444`。 */
export function parseAddress(value: string): { host: string; port: number } | null {
  const match = /^(\*|\[[^\]]*\]|[^:*]+):(\d+)$/.exec(value.trim());
  if (match === null) return null;
  const raw = match[1] ?? '';
  const host = raw.startsWith('[') ? raw.slice(1, -1) : raw;
  const port = Number(match[2]);
  return host !== '' && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}
