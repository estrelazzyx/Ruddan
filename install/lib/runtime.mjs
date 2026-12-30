// 启动器用到的进程、端口和后台服务文件的小工具。不依赖第三方包。
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import net from 'node:net';
import { delimiter, join } from 'node:path';
import { hasWindowsOwner } from './windows-host.mjs';
import { windowsPrograms } from '../../apps/server/src/windows-program.ts';
import { SERVER_ENTRY, SERVICE_LABEL, SERVICE_UNIT } from './paths.mjs';

export const LOOPBACK = '127.0.0.1';

/** 先写临时文件再改名，避免写到一半崩溃留下残缺内容。 */
export function writeFileAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, file);
}

/** 试着监听一个端口：能监听就是空闲的。 */
export function canListen(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.on('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** 让系统分配一个空闲端口。 */
export async function pickFreePort(host = LOOPBACK) {
  const server = net.createServer();
  server.unref();
  const port = await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * 选定服务端要用的端口。上次的端口还空闲就沿用，这样书签和已配对的客户端不会失效；
 * 否则让系统换一个。
 */
export async function choosePort(portFile, preferred, host = LOOPBACK) {
  const previous = readPort(portFile);
  if (previous && (await canListen(host, previous))) return previous;
  if (Number.isInteger(preferred) && preferred > 0 && preferred < 65536) {
    if (await canListen(host, preferred)) return preferred;
  }
  return pickFreePort(host);
}

function readPositiveInteger(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  if (!/^\d+$/.test(raw)) return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function readPort(portFile) {
  const value = readPositiveInteger(portFile);
  return value <= 65535 ? value : 0;
}

export function readPid(pidFile) {
  return readPositiveInteger(pidFile);
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 没有权限发信号说明进程存在，只是不归我们管。
    return error.code === 'EPERM';
  }
}

/**
 * 确认这个进程确实是 Ruddan 的服务端，再对它发信号。
 * 进程号会被系统回收，只看进程号可能误杀别的程序。
 */
export function isMarinaServer(pid, home) {
  if (!isAlive(pid)) return false;
  if (process.platform === 'win32') return hasWindowsOwner(home, pid);
  if (process.platform === 'linux') {
    // C 语言环境中的 ps 会把中文替换为问号。保留内核给出的参数边界和原始路径。
    try {
      const argv = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
      return matchesServerArgs(argv, home);
    } catch { return false; }
  }
  const result = spawnSync('/bin/ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8', env: { LC_ALL: 'en_US.UTF-8' },
  });
  const command = (result.stdout || '').trim();
  // macOS 的 ps 把两个路径用空格连接。用固定的运行时后缀定位分隔符，目录名可含空格。
  const marker = '/runtime/node/bin/node ';
  const split = command.indexOf(marker);
  if (split < 0) return false;
  const entry = split + marker.length;
  return matchesServerArgs([command.slice(0, entry - 1), command.slice(entry)], home);
}

export function matchesServerArgs([runtime, entry], home) {
  const suffix = '/app/current/' + SERVER_ENTRY;
  if (!entry?.endsWith(suffix)) return false;
  const base = entry.slice(0, -suffix.length);
  if (runtime !== join(base, 'runtime/node/bin/node')) return false;
  if (!home || entry === join(home, 'app/current', SERVER_ENTRY)) return true;
  const prefix = join(home, 'standalone') + '/';
  return base.startsWith(prefix) && /^[0-9a-f]{64}$/.test(base.slice(prefix.length));
}

export function canConnect(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on('error', () => finish(false));
    socket.on('connect', () => finish(true));
  });
}

export const PATH_MARKER = '__MARINA_PATH__';

/** 从登录 shell 的输出里取出搜索路径。取不到返回空字符串。 */
export function parseLoginPath(stdout) {
  const line = String(stdout)
    .split('\n')
    .findLast((item) => item.includes(PATH_MARKER));
  if (!line) return '';
  return line.slice(line.indexOf(PATH_MARKER) + PATH_MARKER.length).trim();
}

/**
 * 用户登录 shell 里的搜索路径。很多人用版本管理器装命令行工具，那些路径只在登录 shell
 * 里出现；后台服务如果不按这条路径找，就会出现“命令行里能用，服务里找不到”（FR-INS-08）。
 * 失败或超时都退回当前进程的路径。
 */
export function loginShellPath(env = process.env) {
  if (process.platform === 'win32') return env.PATH || env.Path || '';
  const shell = env.SHELL;
  const fallback = env.PATH || '';
  if (!shell || !existsSync(shell)) return fallback;
  const result = spawnSync(shell, ['-lic', `echo ${PATH_MARKER}"$PATH"`], {
    encoding: 'utf8',
    timeout: 8000,
    env: { ...env, HISTFILE: '/dev/null', TERM: 'dumb' },
  });
  return parseLoginPath(result.stdout) || fallback;
}

/**
 * 交给服务端的搜索路径：用户自己的工具链在前，Ruddan 的私有 Node 在后。
 * 服务端本身用私有 Node 的绝对路径启动，不靠搜索路径，所以不打扰用户项目对 Node 版本的选择。
 */
export function serverPath(paths, nodeBin, separator = delimiter) {
  const parts = String(paths || '').split(separator).filter(Boolean);
  if (!parts.includes(nodeBin)) parts.push(nodeBin);
  return parts.join(separator);
}

/** 在一组搜索路径里被动地找一个可执行文件。只做存在性与权限检查，不运行它。 */
export function findOnPath(name, paths) {
  const candidates = process.platform === 'win32' ? windowsPrograms(name, paths)
    : String(paths || '').split(delimiter).filter(Boolean).map(dir => join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // 这个目录读不了或文件不可执行，接着看下一个。
    }
  }
  return '';
}

// ---- 后台服务（macOS 用 launchd，Linux 用 systemd 用户单元）----

// 后台服务的定义文件一律放在当前用户的主目录下，与 MARINA_HOME 设在哪里无关。
function servicePaths(userHome = homedir(), uid = process.getuid?.() ?? 0) {
  return {
    plist: join(userHome, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`),
    unit: join(userHome, '.config', 'systemd', 'user', SERVICE_UNIT),
    uid,
  };
}

/** launchd 的属性列表。程序一律从稳定的启动器路径启动（FR-ENV-11）。 */
export function renderPlist(home, launcher, extraEnv = {}) {
  const env = Object.entries({ MARINA_HOME: home, ...extraEnv })
    .map(([key, value]) => `      <key>${escapeXml(key)}</key>\n      <string>${escapeXml(value)}</string>\n`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${escapeXml(launcher)}</string>
        <string>__run</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${escapeXml(home)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>StandardOutPath</key>
    <string>${escapeXml(join(home, 'log', 'service.out.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(join(home, 'log', 'service.err.log'))}</string>
    <key>EnvironmentVariables</key>
    <dict>
${env}    </dict>
</dict>
</plist>
`;
}

// 用户指定的安装目录可能含有空格和 systemd 的说明符。拒绝换行，不能让路径跨配置行。
function unitValue(value) {
  if (/[\r\n\0]/.test(value)) throw new Error('服务路径不能包含换行或空字符');
  return value.replaceAll('%', '%%');
}

function unitWord(value) {
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : JSON.stringify(value);
}

export function renderUnit(home, launcher, dataDir) {
  // systemd 的首个参数是可执行文件路径。百分号会被展开，美元符号原样保留。
  const command = unitWord(unitValue(launcher));
  const env = [`MARINA_HOME=${unitValue(home)}`, ...(dataDir ? [`MARINA_DATA_DIR=${unitValue(dataDir)}`] : [])];
  return `[Unit]
Description=Ruddan server
After=network.target

[Service]
Type=exec
ExecStart=${command} __run
WorkingDirectory=${unitValue(home)}
${env.map(value => 'Environment=' + unitWord(value)).join('\n')}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function serviceInstalled(home, userHome = homedir()) {
  if (process.platform === 'win32') return '';
  const { plist, unit } = servicePaths(userHome);
  // 同一系统账号可以独立使用多个 MARINA_HOME。只接管属于当前目录的服务。
  if (existsSync(plist)) {
    const actual = readFileSync(plist, 'utf8');
    const value = actual.match(/<key>MARINA_HOME<\/key>\s*<string>([^<]*)<\/string>/)?.[1];
    if (value === escapeXml(home)) return 'launchd';
  }
  if (existsSync(unit)) {
    const lines = readFileSync(unit, 'utf8').split('\n');
    const value = lines.find(line => line.startsWith('Environment="MARINA_HOME='));
    if (value ? value === 'Environment=' + unitWord('MARINA_HOME=' + unitValue(home)) :
        lines.includes('WorkingDirectory=' + home)) return 'systemd';
  }
  return '';
}

export function serviceFilePath(home, kind, userHome = homedir()) {
  const { plist, unit } = servicePaths(userHome);
  return kind === 'launchd' ? plist : unit;
}

/** launchd 里服务的目标名：gui/<用户号>/<标签>。 */
export function launchdTarget(userHome = homedir()) {
  const { uid } = servicePaths(userHome);
  return `gui/${uid}/${SERVICE_LABEL}`;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
