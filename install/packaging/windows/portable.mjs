// Windows 的单文件程序使用普通文件，不要求开发者模式或创建符号链接的权限。
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../lib/archive.mjs';

export function architecture(bytes) {
  assert.ok(bytes.length >= 64 && bytes.subarray(0, 2).toString() === 'MZ', '应为 Windows 程序');
  const offset = bytes.readUInt32LE(0x3c);
  assert.ok(offset >= 64 && offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550, '缺少 PE 文件头');
  const machine = bytes.readUInt16LE(offset + 4);
  assert.ok(machine === 0x8664 || machine === 0xaa64, '只支持 x64 或 arm64');
  return machine === 0xaa64 ? 'arm64' : 'x64';
}

// 交叉构建时无法加载另一平台的原生模块。打包前确认每个原生文件都匹配目标架构。
export function checkPtyArchitecture(entries, arch) {
  const native = entries.filter(({ path }) => path.includes('/node_modules/node-pty/') && /\.(?:node|dll|exe)$/i.test(path));
  assert.ok(native.length, '未找到 Windows 的终端组件');
  for (const { abs, path } of native) {
    assert.equal(architecture(readFileSync(abs)), arch, '终端组件与目标架构不符 ' + path);
  }
}

// 官方发行清单 https://nodejs.org/download/release/v24.24.0/SHASUMS256.txt
const runtimeHashes = {
  'win32-arm64': 'd195496fd982b3eb399836039a4e94a110c887aa500d33ac3e4c0a4f347de096',
  'win32-x64': '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e',
};

export function windowsTarget(node) {
  const digest = sha256(readFileSync(node));
  const name = Object.keys(runtimeHashes).find(key => runtimeHashes[key] === digest);
  if (!name) throw new Error('请提供 Windows 官方 Node.js 24.24.0 x64 或 arm64 的 node.exe，文件摘要不符');
  return name;
}

// 不能把 .ts 放进 node_modules。这里按原包的显式 exports 生成 ESM 转发入口，
// 使运行时始终加载工作区外层的同一份源码。转发文件也在安装清单的逐文件校验内。
export function portableEntries(root, stage, links, entries) {
  const known = new Set(entries.map(item => item.path));
  const files = [];
  for (const [name, target] of Object.entries(links)) {
    if (!/^@marina\/[a-z][a-z0-9-]*$/.test(name) || !['packages/', 'apps/'].some(p => target === p + name.slice(8))) {
      throw new Error('不支持的工作区路径 ' + target);
    }
    const spec = JSON.parse(readFileSync(join(root, target, 'package.json'), 'utf8'));
    if (!spec.exports) continue;
    const output = join(stage, 'modules', name);
    mkdirSync(output, { recursive: true });
    function add(file, content) {
      const path = 'app/current/node_modules/' + name + '/' + file;
      const abs = join(output, file);
      writeFileSync(abs, content, { flag: 'wx' });
      files.push({ path, abs });
    }
    const exports = {};
    for (const [key, entry] of Object.entries(spec.exports)) {
      if (!/^\.(?:\/[a-z0-9-]+)?$/.test(key) || typeof entry !== 'string' ||
          !/^\.\/src\/[a-zA-Z0-9_/-]+\.ts$/.test(entry) || !known.has('app/current/' + target + '/' + entry.slice(2))) {
        throw new Error('无法为工作区生成入口 ' + name + ' ' + key);
      }
      const file = key === '.' ? 'index.mjs' : 'entry-' + key.slice(2) + '.mjs';
      exports[key] = './' + file;
      add(file, "export * from '../../../" + target + '/' + entry.slice(2) + "';\n");
    }
    add('package.json', JSON.stringify({ name, private: true, type: 'module', exports }) + '\n');
  }
  return files;
}
