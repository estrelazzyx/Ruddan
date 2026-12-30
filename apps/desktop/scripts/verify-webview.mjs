// FR-ENV-01 FR-ENV-03 FR-RMT-02 FR-RMT-14 FR-SEC-06。验证正式壳的启动和导出，所有写入都在临时目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  accessSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const desktop = resolve(import.meta.dirname, '..');
const { values, positionals } = parseArgs({
  options: { package: { type: 'string' }, release: { type: 'boolean' } }, allowPositionals: true,
});
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
if (positionals.length > 1 || !['win32', 'darwin', 'linux'].includes(process.platform)) throw new Error('请指定一个本机内置程序');
const engineFile = windows ? 'marina.exe' : 'marina';
const source = resolve(positionals[0] || join(desktop, 'resources', engineFile));
const packaged = values.package === undefined ? null : realpathSync(values.package);
if (windows && !packaged) throw new Error('Windows 需要 --package 指定本次构建的 NSIS 安装器');
if (!existsSync(source)) throw new Error('请指定当前平台单文件程序的路径');
const buildEnv = { ...process.env };
if (windows) buildEnv.TAURI_CONFIG = readFileSync(join(desktop, 'src-tauri/tauri.windows-single.conf.json'), 'utf8');
const built = execFileSync('cargo', [
  'test', '--locked', '--test', 'desktop-webview', '--features', 'native-smoke', '--no-run', '--message-format=json',
  ...(values.release ? ['--release'] : []),
], {
  cwd: join(desktop, 'src-tauri'), env: buildEnv, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const tester = built.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  .find(row => row.target?.name === 'desktop-webview' && row.executable)?.executable;
assert.ok(tester, '找不到桌面联测程序');

const root = realpathSync(mkdtempSync(join(windows ? homedir() : tmpdir(), 'marina-webview-')));
const stage = join(root, windows ? 'app' : mac ? 'Ruddan.app/Contents' : 'usr');
const binaries = windows ? stage : join(stage, mac ? 'MacOS' : 'bin');
const native = join(binaries, windows ? 'marina-test.exe' : 'marina-test');
const resources = windows ? stage : join(stage, mac ? 'Resources' : 'lib/Ruddan');
const engine = join(resources, 'marina-engine', engineFile);
const read = file => readFileSync(file, 'utf8');

function user(name, notice) {
  const dir = join(root, name);
  const home = join(dir, 'home');
  const downloads = join(dir, 'downloads');
  mkdirSync(downloads, { recursive: true });
  writeFileSync(join(dir, 'fixture'), 'temporary desktop test');
  const env = {
    HOME: dir, TMPDIR: dir, SHELL: '/bin/sh', LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
    PATH: '/usr/bin:/bin', MARINA_DESKTOP_TEST_DIR: dir, MARINA_HOME: home, MARINA_DATA_DIR: join(dir, 'data'),
  };
  if (notice) env.MARINA_DESKTOP_TEST_NOTICE = notice;
  if (windows) {
    const system = process.env.SystemRoot;
    assert.ok(system);
    const system32 = join(system, 'System32');
    Object.assign(env, {
      SystemRoot: system, WINDIR: system, TEMP: dir, TMP: dir, USERPROFILE: dir, PATH: system32,
      ComSpec: join(system32, 'cmd.exe'), APPDATA: join(dir, 'roaming'), LOCALAPPDATA: join(dir, 'local'),
      WEBVIEW2_USER_DATA_FOLDER: join(dir, 'webview-profile'),
    });
    delete env.SHELL;
    for (const folder of [env.LOCALAPPDATA, env.APPDATA]) mkdirSync(folder);
  }
  for (const key of ['DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'WAYLAND_DISPLAY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const run = (file, args) => execFileSync(file, args, { env, cwd: dir, encoding: 'utf8',
    timeout: 65000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'inherit'] });
  return { dir, home, downloads, run, env, preview: () => decodeURIComponent(read(join(dir, 'preview'))) };
}

let local;
try {
  if (packaged) {
    // 只解到临时目录，不运行安装脚本。测试程序作为同级入口，不替换包内程序。
    if (windows) {
      const { stageWindows } = await import('../../../install/packaging/windows/inspect.mjs');
      const report = stageWindows(packaged, source, stage);
      assert.equal(report.arch, process.arch, '请使用匹配的原生 Node 和桌面构建');
    } else if (mac) {
      execFileSync('ditto', [packaged, join(root, 'Ruddan.app')]);
      const plist = join(stage, 'Info.plist');
      assert.equal(execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', plist], { encoding: 'utf8' }).trim(), 'marina-desktop');
    } else {
      execFileSync('dpkg-deb', ['--extract', packaged, root]);
      const entries = join(stage, 'share/applications');
      const file = readdirSync(entries).find(name => name.endsWith('.desktop'));
      assert.ok(file, '缺少 Linux 桌面入口');
      assert.match(read(join(entries, file)), /^Exec=(?:\/usr\/bin\/)?marina-desktop(?:\s|$)/m);
    }
    accessSync(join(binaries, windows ? 'marina-desktop.exe' : 'marina-desktop'), constants.X_OK);
    accessSync(engine, constants.X_OK);
    if (!windows) execFileSync('cmp', [source, engine]);
    console.log('已核对应用包桌面入口、两份执行权限和内置程序的全部字节');
  } else {
    mkdirSync(binaries, { recursive: true });
    mkdirSync(join(resources, 'marina-engine'), { recursive: true });
    copyFileSync(source, engine);
  }
  copyFileSync(tester, native, constants.COPYFILE_EXCL);
  // 固定本机测试目录不可用，远程地址也不合法。两次都只应显示对应模式的说明。
  const broken = user('目录不可用', 'local');
  writeFileSync(broken.home, 'not a directory', { flag: 'wx' });
  broken.run(native, []);
  assert.equal(read(broken.home), 'not a directory');
  const invalid = user('无效地址', 'remote');
  invalid.run(native, ['--url=invalid-remote-input']);
  assert.ok(!existsSync(invalid.home));
  for (const profile of [broken, invalid]) {
    assert.ok(!existsSync(join(profile.dir, 'data')));
    assert.deepEqual(readdirSync(profile.downloads), []);
  }
  console.log('本机目录不可用和远程地址无效分别显示操作说明，未启动服务或修改数据');
  local = user('本机');
  local.run(native, []);
  const snapshot = read(join(local.downloads, 'ruddan-telemetry.json'));
  assert.equal(snapshot, local.preview(), '实际下载与预览应逐字一致');
  const data = JSON.parse(snapshot);
  assert.deepEqual(Object.keys(data).sort(), ['schemaVersion', 'version']);
  assert.equal(data.schemaVersion, 1);
  assert.ok(data.version);
  const files = readdirSync(local.downloads).sort();
  assert.equal(files.length, 2);
  assert.match(files[0], /^ruddan-diagnostics-\d{4}-\d{2}-\d{2}\.json$/);
  const diagnostics = read(join(local.downloads, files[0]));
  const bundle = JSON.parse(diagnostics);
  assert.equal(bundle.paths, 'redacted');
  assert.equal(bundle.environment.dataDir, '…/data');
  assert.ok(!diagnostics.includes(local.dir));
  assert.ok(!Object.hasOwn(bundle, 'telemetry'));
  console.log('已核对诊断包的默认路径脱敏与两份独立的 JSON 文件');
  const pidFile = join(local.home, 'run/server.pid');
  const pid = read(pidFile);
  const port = Number(read(join(local.home, 'run/server.port')));
  const url = 'http://127.0.0.1:' + port;
  const cli = (...args) => local.run(engine, args);
  assert.ok(cli('start').includes(url));
  assert.equal(read(pidFile), pid, '关闭桌面端后命令行应复用同一个服务端');
  const status = JSON.parse(cli('env', 'status', '--json'));
  assert.ok(status.ok && status.data.environmentId);
  console.log('本机嵌入启动、导出 ' + Buffer.byteLength(snapshot) + ' B、预览比对、关闭后 CLI 复用通过');
  const links = user('网页链接');
  links.env.MARINA_DESKTOP_TEST_LINKS = '1';
  links.run(native, ['--url', url]);
  assert.equal(read(join(links.dir, 'browser-events')), url + '/docs/setup?section=git#pr\n');
  assert.ok(!existsSync(links.home) && !existsSync(join(links.dir, 'data')));
  console.log('链接核对、取消、来源隔离和单次交接通过，系统浏览器由临时记录器替代');

  const chooser = user('启动与连接');
  const preference = join(chooser.dir, 'config', 'startup.json');
  const exercise = (step, saved) => {
    chooser.env.MARINA_DESKTOP_TEST_CONNECT = step;
    chooser.env.MARINA_DESKTOP_TEST_SERVER = url;
    chooser.run(native, ['--choose']);
    assert.deepEqual(JSON.parse(read(preference)), saved);
    assert.ok(!existsSync(chooser.home) && !existsSync(join(chooser.dir, 'data')));
    assert.equal(read(pidFile), pid);
    assert.deepEqual(readdirSync(chooser.downloads), []);
  };
  exercise('first', { mode: 'remote', url });
  exercise('restore', { mode: 'ask' });
  exercise('ask', { mode: 'ask' });
  exercise('return', { mode: 'ask' });
  exercise('second', { mode: 'ask' });
  writeFileSync(preference, '{');
  exercise('damaged', { mode: 'local' });
  console.log('桌面菜单、选择窗口、仅保存地址、重启复用、每次询问、临时连接和设置损坏恢复通过');
  // DP-1。只连接指定的主机，不能为远程页面创建本机服务、终端或本机数据目录。
  const remote = user('仅远程');
  remote.run(native, ['--url', url + '/']);
  assert.equal(remote.preview(), snapshot);
  assert.deepEqual(readdirSync(remote.downloads), []);
  assert.ok(!existsSync(remote.home));
  assert.ok(!existsSync(join(remote.dir, 'data')));
  assert.equal(JSON.parse(cli('env', 'status', '--json')).data.environmentId, status.data.environmentId);
  assert.equal(read(pidFile), pid);
  console.log('仅远程模式未建本地服务、未落盘，原环境与进程保留');
} finally {
  try {
    if (local && existsSync(join(local.home, 'run/server.pid'))) local.run(engine, ['stop']);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
