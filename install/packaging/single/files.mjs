// 单文件只收运行时入口、已构建的界面和实际使用的依赖。绝不递归打包安装目录或整个仓库。
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { platformKey } from '../../lib/paths.mjs';
import { isExcluded } from '../lib/archive.mjs';

const program = 'app/current/';
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const packageName = /^@marina\/[a-z][a-z0-9-]*$/;

function regular(file) {
  if (!lstatSync(file).isFile()) throw new Error('仅允许普通文件 ' + file);
}

export function singleFiles(root, runtime = process.execPath, target = platformKey()) {
  const windows = ['win32-arm64', 'win32-x64'].includes(target);
  const entries = new Map();
  const links = {};
  function add(key, abs) {
    regular(abs);
    if (entries.has(key)) throw new Error('文件名重复 ' + key);
    entries.set(key, { path: key, abs });
  }
  function include(key) { add(program + key, join(root, key)); }
  function walk(dir, accept) {
    const base = join(root, dir);
    if (!lstatSync(base).isDirectory()) throw new Error('目录不存在或为链接 ' + base);
    for (const item of readdirSync(base, { withFileTypes: true })) {
      const key = dir + '/' + item.name;
      if (item.isSymbolicLink()) throw new Error('拒绝打包链接 ' + key);
      if (item.name.startsWith('.') || isExcluded(item.name)) continue;
      if (item.isDirectory()) {
        if (!['test', 'tests', 'testing', 'fixtures', '__tests__', 'node_modules'].includes(item.name)) walk(key, accept);
      } else if (accept(key) && !/\.(?:test|spec)\./.test(item.name)) include(key);
    }
  }
  // 在指定的工作区目录中收齐服务端和 CLI 的传递依赖，保留源文件相对路径。
  const pending = new Set(['apps/server', 'apps/cli', 'packages/backup']);
  include('package.json');
  for (const workspace of pending) {
    const manifest = workspace + '/package.json';
    include(manifest);
    const pkg = readJson(join(root, manifest));
    if (!packageName.test(pkg.name) || pkg.name !== '@marina/' + basename(workspace)) {
      throw new Error('工作区名字与目录不符 ' + workspace);
    }
    links[pkg.name] = workspace;
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (packageName.test(dep)) pending.add('packages/' + dep.slice('@marina/'.length));
      else if (dep !== 'ws' && dep !== 'node-pty') throw new Error('请先为新增运行依赖配置打包规则 ' + dep);
    }
    walk(workspace + '/src', key => /\.(?:ts|js|mjs|cjs|json)$/.test(key) && !key.endsWith('.d.ts') &&
      !key.endsWith('/test-helpers.ts'));
  }
  for (const name of ['launcher.mjs', 'runtime.mjs', 'paths.mjs', 'windows-host.mjs']) include('install/lib/' + name);
  if (windows) {
    include('install/lib/windows-server.mjs');
    include('install/lib/windows-terminals.mjs');
  }
  walk('apps/web/dist', key => /\.(?:html|js|css|webmanifest|json|svg|ico|png|woff2?)$/.test(key));
  if (!entries.has(program + 'apps/web/dist/index.html')) throw new Error('请先运行 npm run build:web');
  for (const name of ['ws', 'node-pty']) {
    include('node_modules/' + name + '/package.json');
    include('node_modules/' + name + '/LICENSE');
    walk('node_modules/' + name + '/lib', key => key.endsWith('.js'));
  }
  for (const name of ['index.js', 'wrapper.mjs']) include('node_modules/ws/' + name);
  const pty = 'node_modules/node-pty/';
  const search = windows ? ['prebuilds/' + target] : ['build/Release', 'build/Debug', 'prebuilds/' + target];
  const native = search
    .map(dir => pty + dir + '/').find(dir => existsSync(join(root, dir, 'pty.node')));
  if (!native) throw new Error('当前平台缺少 node-pty 原生组件，请在构建机运行 npm rebuild node-pty');
  include(native + 'pty.node');
  const helper = native + 'spawn-helper';
  if (windows) {
    for (const file of ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe', 'winpty-agent.exe', 'winpty.dll']) {
      include(native + file);
    }
  } else if (process.platform === 'darwin' || existsSync(join(root, helper))) {
    include(helper);
    if (!(lstatSync(join(root, helper)).mode & 0o111)) throw new Error('请先运行 node scripts/postinstall.mjs');
  }
  for (const name of ['react', 'react-dom', 'scheduler', '@xterm/xterm', '@xterm/addon-fit']) {
    add('licenses/' + name + '/LICENSE', join(root, 'node_modules', name, 'LICENSE'));
  }
  // 此依赖的版权和许可说明位于源文件头部。
  add('licenses/qrcode-generator/qrcode.mjs', join(root, 'node_modules/qrcode-generator/dist/qrcode.mjs'));
  // The portable Node archive runs with the user's installed Node. Native builds embed it.
  if (runtime !== null) {
    add(windows ? 'runtime/node/bin/node.exe' : 'runtime/node/bin/node', runtime);
    add('runtime/node/LICENSE', join(dirname(runtime), windows ? '.' : '..', 'LICENSE'));
  }
  return { entries: [...entries.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0), links };
}
