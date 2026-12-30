// FR-INS-09，给当前机器的平台与架构产出一个离线可执行文件。运行它不需要 Go、npm 或预装 Node。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildTar, gzipDeterministic, sha256 } from '../lib/archive.mjs';
import { platformKey } from '../../lib/paths.mjs';
import { loadPrivateKey, signTarball } from '../release.mjs';
import { singleFiles } from './files.mjs';
import { checkPtyArchitecture, portableEntries, windowsTarget } from '../windows/portable.mjs';

const root = resolve(import.meta.dirname, '../../..');
function requireTool(command, args, options) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', ...options }).trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('构建机上找不到 ' + command);
    throw error;
  }
}

export function buildSingle({ out, signKey, windowsNode }) {
  if (!out) throw new Error('用法：node install/packaging/single/build.mjs --out <可执行文件> [--sign-key <发布私钥>]');
  if (process.versions.node.split('.')[0] !== '24') throw new Error('请使用发行版 Node.js 24 构建');
  const windows = Boolean(windowsNode) || process.platform === 'win32';
  const runtime = windowsNode ? resolve(windowsNode) : process.execPath;
  const target = windows ? windowsTarget(runtime) : platformKey();
  const arch = target.split('-')[1];
  const node = windows ? 'v24.24.0' : process.version;
  const output = resolve(out);
  if (windows && !/\.exe$/i.test(output)) throw new Error('请指定 .exe 输出文件');
  if (existsSync(output) || existsSync(output + '.sig')) throw new Error('目标已经存在，请指定新路径');
  const key = signKey && loadPrivateKey(signKey);
  const { entries, links } = singleFiles(root, runtime, target);
  if (windows) checkPtyArchitecture(entries, arch);
  const env = {
    ...process.env, GOOS: windows ? 'windows' : process.platform, GOARCH: arch === 'x64' ? 'amd64' : arch,
    CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOENV: 'off', GOPROXY: 'off', GOWORK: 'off', GOFLAGS: '',
  };
  const goRoot = requireTool('go', ['env', 'GOROOT'], { env });
  entries.push({ path: 'licenses/go/LICENSE', abs: join(goRoot, 'LICENSE') });
  mkdirSync(dirname(output), { recursive: true });
  const stage = mkdtempSync(join(dirname(output), '.build-marina-'));
  try {
    copyFileSync(join(import.meta.dirname, 'bootstrap.go'), join(stage, 'bootstrap.go'));
    let sources = ['bootstrap.go', 'posix.go'];
    if (windows) {
      for (const file of ['go.mod', 'go.sum', 'main_windows.go']) {
        copyFileSync(join(import.meta.dirname, '../windows/launcher', file), join(stage, file));
      }
      const module = requireTool('go', ['list', '-mod=readonly', '-m', '-f', '{{.Dir}}', 'golang.org/x/sys'], { cwd: stage, env });
      if (!module) throw new Error('请先在 install/packaging/windows/launcher 中运行 go mod download');
      entries.push({ path: 'licenses/golang.org/x/sys/LICENSE', abs: join(module, 'LICENSE') });
      entries.push(...portableEntries(root, stage, links, entries));
      sources = ['-mod=readonly', '.'];
    } else {
      copyFileSync(join(import.meta.dirname, 'posix.go'), join(stage, 'posix.go'));
    }
    const { tar, files } = buildTar(entries);
    const manifest = JSON.stringify({ format: 1, target, node, files, links: windows ? {} : links });
    writeFileSync(join(stage, 'manifest.json'), manifest);
    writeFileSync(join(stage, 'payload.tar.gz'), gzipDeterministic(tar));
    const exe = join(stage, windows ? 'marina.exe' : 'marina');
    requireTool('go', ['build', '-buildvcs=false', '-trimpath', '-ldflags=-s -w -buildid=', '-o', exe, ...sources],
      { cwd: stage, env });
    if (!windows && process.platform === 'darwin') {
      requireTool('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', exe]);
      requireTool('/usr/bin/codesign', ['--verify', '--strict', exe]);
    }
    const bytes = readFileSync(exe);
    if (key) writeFileSync(join(stage, 'signature'), signTarball(bytes, key) + '\n');
    linkSync(exe, output);
    if (key) linkSync(join(stage, 'signature'), output + '.sig');
    return { output, target, node, files: files.length, bytes: bytes.length, sha256: sha256(bytes),
      directory: sha256(manifest), signed: Boolean(key) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { out: { type: 'string' }, 'sign-key': { type: 'string' }, 'windows-node': { type: 'string' } } });
    console.log(JSON.stringify(buildSingle({ out: values.out, signKey: values['sign-key'], windowsNode: values['windows-node'] }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
