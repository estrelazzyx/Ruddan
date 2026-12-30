// Ruddan 启动器。ruddan 与原有 marina 命令使用同一份服务。
// 职责：启动、停止、查看服务端；打开 Web 界面；注册或注销后台服务；自检；卸载。
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, unlinkSync, lstatSync, readlinkSync,
  copyFileSync, linkSync, mkdtempSync, rmdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { NODE_VERSION, SERVICE_UNIT, cliEntry, layout, marinaHome, serverEntry } from './paths.mjs';
import { hasWindowsOwner, stopWindowsOwner } from './windows-host.mjs';
import {
  LOOPBACK, canConnect, findOnPath, isAlive, isMarinaServer, launchdTarget, loginShellPath, readPid, readPort,
  renderPlist, renderUnit, serverPath, serviceFilePath, serviceInstalled, writeFileAtomic, choosePort,
} from './runtime.mjs';

const serviceHelp = process.platform === 'win32' ? '' : `service install        注册为后台服务（macOS 用 launchd，Linux 用 systemd），登录后自动启动
service uninstall      注销后台服务
`;
const HELP = `Ruddan —— 编码智能体控制台

用法：ruddan [命令]

（不带命令）            启动服务端（没在运行的话）并打开 Web 界面
start                  在后台启动服务端，打印访问地址
serve                  在前台运行服务端（按 Ctrl+C 停止）
stop                   停止服务端
restart                重启服务端
status                 查看运行状态、数据位置和访问地址
open                   打开 Web 界面
${serviceHelp}doctor                 检查本机状态、运行时和已发现的智能体
backup [目标]          备份数据（默认放在安装根目录的 backups/ 下）；backup verify <备份> 校验
backup export <备份> --out <目录>  校验目录或 .tar.gz 后逐表导出 JSONL
restore <备份>         校验通过后停止服务并恢复，原来的数据保留在旁边
uninstall [--purge]    卸载。加 --purge 连数据一起删
help                   这段帮助

命令行扩展支持 pair、env、thread、inbox、delegate、checkpoint、workspace 和 rpc。
运行 ruddan help checkpoint 查看补存用法，或用 ruddan help workspace 核对项目安装许可。
`;

// 启动器的快速检查用的名字。完整的智能体发现（含未安装、未登录、不在搜索路径三种原因）
// 在服务端和设置页里做，这里只回答“搜索路径里有没有”。
const KNOWN_AGENTS = [
  'claude', 'codex', 'opencode', 'gemini', 'aider', 'qwen', 'kimi', 'iflow', 'zcode',
  'cursor-agent', 'copilot', 'droid', 'amp', 'crush', 'kiro',
];

// 首启必须说清的三件事（FR-INS-05）。
function firstRunNotice(dirs) {
  return [
    `数据保存在 ${dirs.data}（数据库、日志、附件都在这个目录）`,
    '默认不上报任何使用数据。可在主机「设置 → 使用数据」逐项选择本机统计，默认全关。',
    serviceInstalled(dirs.home) ? '用 ruddan stop 停止服务，用 ruddan service uninstall 取消登录自启。' : '用 ruddan stop 停止服务。',
  ];
}

function say(...args) {
  console.log(...args);
}

function fail(message, code = 1) {
  console.error(`ruddan: ${message}`);
  process.exit(code);
}

function ensureDirs(dirs) {
  for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function serverUrl(dirs) {
  const port = readPort(dirs.portFile);
  return port ? `http://${LOOPBACK}:${port}` : '';
}

function runningState(home) {
  const dirs = layout(home);
  const pid = readPid(dirs.pidFile);
  if (pid && isAlive(pid)) {
    return { running: true, ours: isMarinaServer(pid, home), pid };
  }
  return { running: false, ours: false, pid: 0 };
}

// 端口文件在停服后会保留，方便下次启动时沿用。只有属于本安装的服务才可作为默认目标。
function localEndpoint(dirs) {
  const { running, ours, pid } = runningState(dirs.home);
  if (!running) return { reason: 'stopped' };
  if (!ours) return { reason: 'unverified', pid };
  const port = readPort(dirs.portFile);
  return port ? { pid, port, url: `http://${LOOPBACK}:${port}` } : { reason: 'no_port', pid };
}

/** 不占用主数据库。启动、停止及备份恢复使用同一把锁，进程退出时自动释放。 */
async function withLaunchLock(home, action) {
  const dirs = layout(home);
  ensureDirs([dirs.run]);
  const guard = new DatabaseSync(join(dirs.run, 'launch.sqlite'));
  try {
    guard.exec('PRAGMA busy_timeout = 30000; BEGIN IMMEDIATE');
    return await action();
  } finally {
    guard.close();
  }
}

function forgetProcess(dirs, pid) {
  if (readPid(dirs.pidFile) === pid) rmSync(dirs.pidFile, { force: true });
}

function logTail(file, lines = 20) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '（没有日志）';
  }
}

/** 服务端只监听回环地址（FR-ENV-05）；要开网络访问必须在界面里显式操作。 */
function serverEnv(dirs, port, managed = false) {
  return {
    ...process.env,
    MARINA_HOME: dirs.home,
    MARINA_DATA_DIR: dirs.data,
    MARINA_HOST: LOOPBACK,
    MARINA_PORT: String(port),
    MARINA_SYSTEMD_USER: managed && process.platform === 'linux' ? '1' : undefined,
    PATH: serverPath(loginShellPath(), dirs.nodeBin),
  };
}

function spawnServer(dirs, port, options) {
  const entry = process.platform === 'win32' ? join(dirs.current, 'install/lib/windows-server.mjs') : serverEntry(dirs.home);
  return spawn(dirs.node, [entry], {
    windowsHide: true,
    cwd: dirs.current,
    env: options.env ?? serverEnv(dirs, port),
    ...options,
  });
}

async function waitUntilListening(url, isDead, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const { port } = new URL(url);
  while (Date.now() < deadline) {
    if (isDead()) return false;
    if (await canConnect(LOOPBACK, Number(port))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/** 后台服务管理器调用的入口：在前台运行服务端，直到被停止。 */
async function runForeground(home, managed = false) {
  return withLaunchLock(home, () => {
    if (!managed && serviceInstalled(home)) {
      fail('此目录已注册后台服务。切换为前台模式前，请先用 ruddan service uninstall 注销。');
    }
    return startForeground(home, managed);
  });
}

async function startForeground(home, managed) {
  const dirs = layout(home);
  if (runningState(home).running) fail('当前目录的服务端已经在运行。');
  if (!existsSync(serverEntry(home))) fail(`找不到服务端入口：${serverEntry(home)}`);
  ensureDirs([dirs.data, dirs.log, dirs.run]);
  const port = await choosePort(dirs.portFile, Number(process.env.MARINA_PORT) || 0);
  const env = serverEnv(dirs, port, managed);
  const child = spawnServer(dirs, port, { stdio: 'inherit', env });
  if (!child.pid) fail('服务端进程没有启动');
  child.on('exit', (code, signalName) => {
    forgetProcess(dirs, child.pid);
    process.exit(code ?? (signalName ? 1 : 0));
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => child.kill(signal));
  }
  recordProcess(dirs, child, port);
  const started = await waitUntilListening(serverUrl(dirs), () => child.exitCode !== null || child.signalCode !== null, 20000);
  if (!started) {
    child.kill('SIGTERM');
    fail('前台服务没有在 20 秒内开始监听。');
  }
  // FR-INS-08。在服务管理器的环境中核对实际交给子进程的 PATH，不执行用户程序。
  if (managed) {
    say('后台服务启动自检');
    doctor(home, env.PATH);
  }
}

function recordProcess(dirs, child, port) {
  try {
    writeFileAtomic(dirs.portFile, String(port) + '\n');
    writeFileAtomic(dirs.pidFile, String(child.pid) + '\n');
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}

function loadService(home) {
  if (process.platform === 'darwin') {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    spawnSync('launchctl', ['bootstrap', domain, serviceFilePath(home, 'launchd')]);
    spawnSync('launchctl', ['kickstart', launchdTarget()]);
  } else {
    spawnSync('systemctl', ['--user', 'start', SERVICE_UNIT]);
  }
}

async function startServer(home) {
  // 注册和独立启动之间不能插队。后台服务的 __run 要自己获取锁，等待它之前先释放锁。
  const url = await withLaunchLock(home, () => serviceInstalled(home) ? null : startBackground(home, false));
  return url ?? startBackground(home, true);
}

async function startBackground(home, managed) {
  const dirs = layout(home);
  const state = runningState(home);
  if (state.running) {
    if (!state.ours) {
      fail(`${dirs.pidFile} 里记的进程 ${state.pid} 不是 Ruddan 的服务端。请先处理它，或删掉这个文件。`);
    }
    const url = serverUrl(dirs);
    if (!url || !(await waitUntilListening(url, () => !isAlive(state.pid), 20000))) {
      fail('记录的服务进程没有开始监听。请运行 ruddan status 核对安装位置和日志。');
    }
    say(`服务端已在运行：${url}（进程 ${state.pid}）`);
    return url;
  }
  if (!existsSync(serverEntry(home))) {
    fail(`找不到服务端入口：${serverEntry(home)}。这份程序副本不完整，请重新安装。`);
  }
  if (managed) {
    // 注册服务的 __run 会在锁内创建目录。此处没有锁，不能在恢复中途重建数据目录。
    loadService(home);
    const deadline = Date.now() + 20000;
    let listening = false;
    while (Date.now() < deadline) {
      if (runningState(home).ours && await canConnect(LOOPBACK, readPort(dirs.portFile))) {
        listening = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const url = serverUrl(dirs);
    if (!listening) {
      const log = process.platform === 'linux' ? 'journalctl --user -u ' + SERVICE_UNIT : join(dirs.log, 'service.err.log');
      fail(`后台服务没有在 20 秒内启动，请查看 ${log}`);
    }
    say(`已通过后台服务启动：${url}`);
    return url;
  }

  ensureDirs([dirs.data, dirs.log, dirs.run]);
  const port = await choosePort(dirs.portFile, Number(process.env.MARINA_PORT) || 0);
  const logFd = openSync(dirs.serverLog, 'a', 0o600);
  const child = spawnServer(dirs, port, { detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  closeSync(logFd);
  if (!child.pid) fail('服务端进程没有启动');
  recordProcess(dirs, child, port);
  const url = `http://${LOOPBACK}:${port}`;
  const started = await waitUntilListening(url, () => child.exitCode !== null || child.signalCode !== null, 20000);
  if (!started) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    forgetProcess(dirs, child.pid);
    console.error(logTail(dirs.serverLog));
    fail(`服务端没有在 20 秒内开始监听。日志在 ${dirs.serverLog}`);
  }
  say(`服务端已启动：${url}（进程 ${child.pid}）`);
  return url;
}

async function stopServer(home) {
  if (serviceInstalled(home)) return stopRunning(home);
  return withLaunchLock(home, () => stopRunning(home));
}

async function stopRunning(home) {
  const dirs = layout(home);
  const kind = serviceInstalled(home);
  if (kind === 'launchd') {
    stopLaunchd(home);
    say('已停止后台服务。下次登录仍会自动启动，取消自启请执行 ruddan service uninstall。');
    return;
  }
  if (kind === 'systemd') {
    const result = spawnSync('systemctl', ['--user', 'stop', SERVICE_UNIT]);
    if (result.status !== 0) fail('后台服务未能停止。' + (result.error?.message ?? result.stderr?.toString().trim()));
    say('已停止后台服务。下次登录仍会自动启动，不需要的话执行 ruddan service uninstall。');
    return;
  }
  const state = runningState(home);
  if (!state.running) {
    rmSync(dirs.pidFile, { force: true });
    say('服务端没有在运行。');
    return;
  }
  if (!state.ours) fail(`进程 ${state.pid} 不是 Ruddan 的服务端，不动它。`);
  if (process.platform === 'win32') stopWindowsOwner(home, state.pid);
  else process.kill(state.pid, 'SIGTERM');
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && isAlive(state.pid)) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (isAlive(state.pid)) {
    if (process.platform === 'win32') fail('等待服务端退出超时，保留当前服务记录');
    if (isMarinaServer(state.pid, home)) process.kill(state.pid, 'SIGKILL');
  }
  rmSync(dirs.pidFile, { force: true });
  say(`已停止服务端（进程 ${state.pid}）。`);
}

function openBrowser(url) {
  if (process.platform === 'darwin') spawnSync('open', [url]);
  else if (process.platform === 'win32') {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !process.env.SystemRoot) fail('无法确定本机入口');
    spawnSync(join(process.env.SystemRoot, 'explorer.exe'), [url], { windowsHide: true, stdio: 'ignore' });
  }
  else spawnSync('xdg-open', [url], { stdio: 'ignore' });
}

function pinnedLauncher(dirs) {
  return join(dirs.home, 'standalone', 'service', basename(dirs.standalone), 'marina');
}

/** 只在用户注册服务时保留当前完整的可执行文件。安装其他版本不会替换后台入口。 */
function pinExecutable(dirs) {
  const target = pinnedLauncher(dirs);
  const source = process.env.MARINA_SINGLE_EXE;
  if (!source || !lstatSync(source).isFile()) fail('找不到单文件启动器。');
  const parent = dirname(target);
  ensureDirs([parent]);
  if (!existsSync(target)) {
    const stage = mkdtempSync(join(parent, '.pin-'));
    try {
      const copy = join(stage, 'marina');
      copyFileSync(source, copy);
      linkSync(copy, target);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  if (!lstatSync(target).isFile() || !readFileSync(target).equals(readFileSync(source))) {
    fail('后台服务的固定副本与当前程序不一致，未替换。');
  }
  return target;
}

function serviceInstall(home) {
  const dirs = layout(home);
  if (process.platform === 'win32') {
    fail('此版本不支持 Windows 服务注册。用 ruddan start 启动后，关闭界面仍会在后台运行。');
  }
  // 注册服务不会接管、杀掉或另起一份现有的独立进程。
  if (runningState(home).running) {
    fail('此目录已有运行中的进程。请先用 ruddan status 核对，停止后再执行 ruddan service install。');
  }
  const kind = process.platform === 'darwin' ? 'launchd' : 'systemd';
  if (kind === 'systemd' && !(process.platform === 'linux' && existsSync('/run/systemd/system'))) {
    fail('当前平台不支持注册后台服务。服务端可以照常用 ruddan start 启动。');
  }
  if (existsSync(serviceFilePath(home, kind)) && serviceInstalled(home) !== kind) {
    fail('已注册的 Ruddan 服务属于另一个安装目录，未覆盖。');
  }
  const launcher = dirs.standalone ? pinExecutable(dirs) : join(dirs.bin, 'marina');
  if (!existsSync(launcher)) fail('启动器不存在，请重新安装。');
  ensureDirs([dirs.log]);
  const data = process.env.MARINA_DATA_DIR;
  if (process.platform === 'darwin') {
    const plist = serviceFilePath(home, 'launchd');
    mkdirSync(dirname(plist), { recursive: true });
    writeFileAtomic(plist, renderPlist(dirs.home, launcher, data ? { MARINA_DATA_DIR: data } : {}), 0o644);
    spawnSync('launchctl', ['bootout', launchdTarget()]);
    const result = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid?.() ?? 0}`, plist]);
    if (result.status !== 0) fail(`launchd 没能加载服务：${result.stderr?.toString().trim() || result.stderr}`);
    say(`已注册后台服务并请求启动。登录后会自动运行。日志在 ${dirs.log}`);
    return;
  }
  if (process.platform === 'linux' && existsSync('/run/systemd/system')) {
    const unit = serviceFilePath(home, 'systemd');
    mkdirSync(dirname(unit), { recursive: true });
    writeFileAtomic(unit, renderUnit(dirs.home, launcher, data), 0o644);
    const reload = spawnSync('systemctl', ['--user', 'daemon-reload']);
    if (reload.status !== 0) fail('无法重新加载用户服务。' + (reload.error?.message ?? reload.stderr?.toString().trim()));
    const enabled = spawnSync('systemctl', ['--user', 'enable', '--now', SERVICE_UNIT]);
    if (enabled.status !== 0) fail(`systemd 没能启用服务：${enabled.stderr?.toString().trim() || enabled.stderr}`);
    say('已注册后台服务并请求启动。登录后会自动运行。');
    return;
  }
  fail('当前平台不支持注册后台服务。服务端可以照常用 ruddan start 启动。');
}

function serviceUninstall(home) {
  const kind = serviceInstalled(home);
  if (kind === 'launchd') {
    stopLaunchd(home);
    rmSync(serviceFilePath(home, 'launchd'), { force: true });
  } else if (kind === 'systemd') {
    const result = spawnSync('systemctl', ['--user', 'disable', '--now', SERVICE_UNIT]);
    if (result.status !== 0) fail('后台服务未能注销。' + (result.error?.message ?? result.stderr?.toString().trim()));
    rmSync(serviceFilePath(home, 'systemd'), { force: true });
    spawnSync('systemctl', ['--user', 'daemon-reload']);
  } else {
    say('没有注册过后台服务。');
    return;
  }
  say('已注销后台服务。');
}

function stopLaunchd(home) {
  const result = spawnSync('launchctl', ['bootout', launchdTarget()]);
  if (result.error || (result.status !== 0 && runningState(home).running)) {
    fail('后台服务未能停止。' + (result.error?.message ?? result.stderr?.toString().trim()));
  }
}

function isLinkTo(link, target) {
  try {
    return lstatSync(link).isSymbolicLink() && readlinkSync(link) === target;
  } catch {
    return false;
  }
}

async function uninstall(home, purge) {
  const dirs = layout(home);
  if (dirs.standalone) {
    // 可以与目录版共用数据，不可把另一份安装的 app、bin 或 runtime 作为本版文件删掉。
    const state = runningState(home);
    const service = serviceInstalled(home);
    const launcher = pinnedLauncher(dirs);
    const registered = service && readFileSync(serviceFilePath(home, service), 'utf8');
    const ownsService = registered && registered.includes(basename(dirs.standalone) + '/marina');
    const windows = process.platform === 'win32';
    const ownsProcess = state.running && (windows ? hasWindowsOwner(home, state.pid, dirs.standalone)
      : isMarinaServer(state.pid, dirs.standalone));
    if (purge && ((service && !ownsService) || (state.running && !ownsProcess))) {
      fail('其他版本仍在使用这份数据，请先停止该服务。');
    }
    if (windows) {
      const { prepareWindowsRemoval } = await import('./windows-terminals.mjs');
      await withLaunchLock(home, async () => {
        const live = runningState(home);
        if (live.running && !hasWindowsOwner(home, live.pid, dirs.standalone)) {
          fail('此安装目录的服务已变化，请先核对正在使用的版本，安装保留。');
        }
        await prepareWindowsRemoval(dirs.data, () => live.running ? stopRunning(home) : undefined);
      });
    } else {
      if (ownsService) serviceUninstall(home);
      else if (ownsProcess) await stopServer(home);
      rmSync(dirs.standalone, { recursive: true, force: true });
    }
    if (existsSync(launcher)) unlinkSync(launcher);
    if (purge) {
      for (const dir of ['data', 'log', 'run']) rmSync(join(home, dir), { recursive: true, force: true });
    }
    if (windows) say(purge ? '已清除默认数据目录。' : '数据保留在 ' + dirs.data);
    else say(purge ? '已移除本版本和默认数据目录。' : '已移除本版本，数据保留在 ' + dirs.data);
    return;
  }
  await stopServer(home);
  serviceUninstall(home);
  for (const name of ['ruddan', 'marina']) {
    const launcher = join(dirs.bin, name);
    for (const dir of ['/usr/local/bin', join(homedir(), '.local', 'bin')]) {
      const link = join(dir, name);
      if (isLinkTo(link, launcher)) unlinkSync(link);
    }
  }
  const alias = join(dirs.bin, 'ruddan');
  if (isLinkTo(alias, 'marina')) unlinkSync(alias);
  rmSync(join(dirs.bin, 'marina'), { force: true });
  try { rmdirSync(dirs.bin); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
  }
  for (const dir of [join(dirs.home, 'app'), dirs.runtime]) rmSync(dir, { recursive: true, force: true });
  if (purge) {
    rmSync(dirs.home, { recursive: true, force: true });
    say('已卸载，数据也一并删除。');
    return;
  }
  say(`已卸载。数据保留在 ${dirs.data}，想彻底清除请删除 ${dirs.home}`);
}

function doctor(home, paths = loginShellPath()) {
  const dirs = layout(home);
  const node = dirs.node;
  const version = spawnSync(node, ['-v'], { encoding: 'utf8' }).stdout?.trim() || '';
  const expected = dirs.standalone ? process.version : 'v' + NODE_VERSION;
  say(version === expected ? `运行时     正常：Node ${version}` : `运行时     异常：期望 Node ${expected}，实际“${version || '找不到'}”`);
  say(existsSync(serverEntry(home)) ? '服务端入口 正常' : `服务端入口 缺失：${serverEntry(home)}`);
  status(home);

  // 只做被动的存在性检查：不启动会话，不触发登录，不运行 hooks。
  const found = KNOWN_AGENTS.map((name) => findOnPath(name, paths)).filter(Boolean);
  if (found.length === 0) {
    say('智能体     搜索路径里没有发现受支持的智能体。装好并登录后，在界面的设置里重新扫描；也可以先用“通用终端”。');
  } else {
    say(`智能体     搜索路径里发现 ${found.length} 个：${found.map((file) => basename(file)).join('、 ')}`);
  }
}

function status(home) {
  const dirs = layout(home);
  const state = localEndpoint(dirs);
  if (state.reason === 'stopped') {
    say('服务端     未运行，执行 ruddan start 启动');
  } else if (state.reason === 'unverified') {
    say(`服务端     无法确认进程 ${state.pid} 属于此安装，请核对 ${dirs.pidFile}`);
  } else if (state.reason === 'no_port') {
    say(`服务端     进程 ${state.pid} 缺少有效端口记录，请核对 ${dirs.portFile}`);
  } else {
    say(`服务端     运行中（进程 ${state.pid}）${state.url}`);
  }
  const kind = serviceInstalled(home);
  if (process.platform !== 'win32') say(kind ? `后台服务   已注册（${kind}）` : '后台服务   未注册');
  say(`安装位置   ${dirs.current}`);
  say(`数据目录   ${dirs.data}`);
  say(`日志       ${dirs.serverLog}`);
}

/**
 * 不属于启动器的命令交给命令行扩展 apps/cli（配对、线程、收件箱等）。
 * 它怎么连服务端由它自己决定，这里只把环境交代清楚。调用方式：
 *   <私有 node> <程序副本>/apps/cli/<bin 入口> <子命令> [参数…]
 * 环境变量：MARINA_HOME、MARINA_DATA_DIR、MARINA_PORT、MARINA_URL（服务不可用时端口和地址均为空）、
 * PATH（登录 shell 的搜索路径在前，私有 Node 在后）。工作目录是程序副本。
 */
function delegateToCli(home, argv) {
  const dirs = layout(home);
  const entry = cliEntry(home);
  if (!entry) fail(`不认识的命令：${argv[0]}（命令行扩展 apps/cli 还没有安装）\n\n${HELP}`, 2);
  const local = localEndpoint(dirs);
  const result = spawnSync(dirs.node, [entry, ...argv], {
    cwd: dirs.current,
    stdio: 'inherit',
    env: {
      ...process.env,
      MARINA_HOME: dirs.home,
      MARINA_DATA_DIR: dirs.data,
      MARINA_PORT: local.port ? String(local.port) : '',
      MARINA_URL: local.url ?? '',
      MARINA_LAUNCHER_UNAVAILABLE: local.reason,
      PATH: serverPath(loginShellPath(), dirs.nodeBin),
    },
  });
  process.exit(result.status ?? 1);
}

/**
 * 备份与恢复由 @marina/backup 提供，这里只负责两件事：交代数据目录；恢复前先把服务端停掉。
 * 命令行入口是程序副本里的 packages/backup/src/cli.ts。
 */
function runBackup(home, args) {
  const dirs = layout(home);
  const entry = join(dirs.current, 'packages', 'backup', 'src', 'cli.ts');
  if (!existsSync(entry)) fail('这份安装里没有备份工具（packages/backup），请重新安装。');
  const result = spawnSync(dirs.node, [entry, ...args], {
    stdio: 'inherit',
    env: { ...process.env, MARINA_DATA_DIR: dirs.data },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function restore(home, target) {
  // 先校验，备份缺失、损坏或来自更高版本时让现有服务继续运行。
  runBackup(home, ['verify', target]);
  return withLaunchLock(home, async () => {
    const pid = runningState(home).pid;
    await stopRunning(home);
    // launchd 返回时，进程可能还在收尾。不要在旧服务释放数据前开始替换。
    const deadline = Date.now() + 10_000;
    while (pid && isAlive(pid) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if ((pid && isAlive(pid)) || runningState(home).running) fail('服务端尚未停止，未恢复数据。请先用 ruddan status 核对。');
    // 恢复工具在读取时再次校验，避免沿用停止前的检查结果。
    runBackup(home, ['restore', target, '--data-dir', layout(home).data]);
  });
}

function appVersion(home) {
  try {
    return `${JSON.parse(readFileSync(join(layout(home).current, 'package.json'), 'utf8')).version ?? 'unknown'}`;
  } catch {
    return 'unknown';
  }
}

function timestamp() {
  return new Date().toISOString().replaceAll(/[:.]/g, '-');
}

async function main(argv) {
  const home = marinaHome();
  if (process.platform === 'win32' && !layout(home).standalone) {
    fail('没有找到 Windows 单文件程序的版本目录，安装位置未改动。');
  }
  const [command, ...rest] = argv;
  switch (command) {
    case '__run':
      return runForeground(home, true);
    case undefined:
    case 'open': {
      const url = await startServer(home);
      if (command === 'open' || argv.length === 0) openBrowser(url);
      if (argv.length === 0) for (const line of firstRunNotice(layout(home))) say(line);
      return;
    }
    case 'start':
      await startServer(home);
      return;
    case 'stop':
      await stopServer(home);
      return;
    case 'restart':
      await stopServer(home);
      await startServer(home);
      return;
    case 'status':
      status(home);
      return;
    case 'service': {
      if (rest[0] === 'install') return withLaunchLock(home, () => serviceInstall(home));
      if (rest[0] === 'uninstall') return serviceUninstall(home);
      fail('用法：ruddan service install | uninstall', 2);
      return;
    }
    case 'doctor':
      doctor(home);
      return;
    case 'uninstall':
      return uninstall(home, rest.includes('--purge'));
    case 'help':
    case '--help':
    case '-h':
      if (['pair', 'env', 'thread', 'inbox', 'delegate', 'checkpoint', 'workspace', 'rpc'].includes(rest[0])) {
        return delegateToCli(home, ['help', ...rest]);
      }
      say(HELP);
      return;
    case 'serve':
      // 在前台运行服务端，按 Ctrl+C 停止。已安装环境里，命令行扩展的 serve 也转到这里。
      return runForeground(home);
    case 'backup': {
      // ruddan backup [目标]           做一份备份（默认放在 <安装根目录>/backups/）
      // ruddan backup verify <备份>    校验
      // ruddan backup export <备份> --out <目录>   把某份备份的表重新导出
      if (rest[0] === 'verify' || rest[0] === 'export') return runBackup(home, rest);
      const out = rest[0] || join(layout(home).home, 'backups', `marina-${timestamp()}`);
      return withLaunchLock(home, () => runBackup(home,
        ['create', '--data-dir', layout(home).data, '--out', out, '--app-version', appVersion(home)]));
    }
    case 'restore': {
      // 恢复前必须停掉服务端；原来的数据会被整体挪到一旁保留，不会被删除。
      const target = rest[0];
      if (!target || rest.length !== 1) fail('用法：ruddan restore <备份>', 2);
      return restore(home, target);
    }
    default:
      if (/^(?:-v|--version|--json|--(?:env|url|timeout)(?:=.*)?)$/.test(command)) return delegateToCli(home, argv);
      if (argv[0].startsWith('-')) fail(`不认识的参数：${argv[0]}\n\n${HELP}`, 2);
      return delegateToCli(home, argv);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => fail(error?.stack || String(error)));
}
