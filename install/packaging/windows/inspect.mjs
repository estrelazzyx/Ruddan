// FR-RMT-02。读取本次生成的 NSIS 包，不执行安装器，也不写入用户的程序目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { architecture } from './portable.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function readBundle(bundle, binary, requireLoader) {
  const sevenzip = process.env.SEVENZIP || (process.platform === 'win32'
    ? join(process.env.ProgramFiles, '7-Zip', '7z.exe') : '7zz');
  const run = (...args) => execFileSync(sevenzip, args, { windowsHide: true, maxBuffer: 192 * 1024 * 1024, timeout: 90000 });
  const archive = resolve(bundle);
  run('t', '-bd', archive);
  const files = run('l', '-slt', '-ba', '-sccUTF-8', archive).toString('utf8').split(/\r?\n/)
    .filter(line => line.startsWith('Path = ')).map(line => line.slice(7));
  function find(pattern) {
    const paths = files.filter(file => pattern.test(file.replaceAll('\\', '/')));
    assert.equal(paths.length, 1, '包内必须恰好有一份 ' + pattern + '，实际为 ' + paths.join(', '));
    return run('x', '-so', '-bd', archive, paths[0]);
  }
  const engine = find(/(?:^|\/)marina-engine\/marina\.exe$/i);
  const desktop = find(/^(?:\$INSTDIR\/)?marina(?:-desktop)?\.exe$/i);
  const arch = architecture(engine);
  assert.ok(readFileSync(binary).equals(engine), '包内程序和验收使用的单文件必须逐字一致');
  assert.equal(architecture(desktop), arch, '桌面与服务端架构不一致');
  const bundled = files.some(file => /(?:^|[\\/])WebView2Loader\.dll$/i.test(file));
  const loader = bundled || requireLoader ? find(/^(?:\$INSTDIR\/)?WebView2Loader\.dll$/i) : null;
  if (loader) assert.equal(architecture(loader), arch, 'WebView2 加载器架构不一致');
  const report = {
    arch, loader: !!loader, loaderSHA256: loader && sha256(loader), files: files.length,
    bytes: engine.length, engineSHA256: sha256(engine),
    desktopSHA256: sha256(desktop), installerSHA256: sha256(readFileSync(archive)),
  };
  return { report, desktop, engine, loader };
}

export function inspect(bundle, binary, requireLoader = false) {
  return readBundle(bundle, binary, requireLoader).report;
}

// 只在验证完成后创建新的临时应用目录。固定目标名，不展开安装器里的脚本和插件。
export function stageWindows(bundle, binary, folder) {
  const { report, desktop, engine, loader } = readBundle(bundle, binary, false);
  mkdirSync(folder);
  mkdirSync(join(folder, 'marina-engine'));
  const write = (name, bytes) => writeFileSync(join(folder, name), bytes, { flag: 'wx' });
  write('marina-desktop.exe', desktop);
  write('marina-engine/marina.exe', engine);
  if (loader) write('WebView2Loader.dll', loader);
  return report;
}

if (import.meta.main) {
  const [bundle, binary] = process.argv.slice(2);
  if (!bundle || !binary) throw new Error('请传入 NSIS 安装包和对应的 marina.exe');
  console.log(JSON.stringify(inspect(bundle, binary, process.argv.includes('--require-loader')), null, 2));
}
