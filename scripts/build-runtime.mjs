// Build an offline Node distribution from the same allowlist as the native executable.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTar, gzipDeterministic, sha256 } from '../install/packaging/lib/archive.mjs';
import { singleFiles } from '../install/packaging/single/files.mjs';
import { buildReceiver } from './build-im-receiver.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.platform + '-' + process.arch;
export const appName = 'Ruddan-node-' + target + '.tar.gz';

export async function buildRuntime(out = resolve(root, 'dist')) {
  const { entries, links } = singleFiles(root, null, target);
  mkdirSync(out, { recursive: true });
  const stage = mkdtempSync(join(out, '.ruddan-'));
  const put = (name, content) => {
    const file = join(stage, name);
    writeFileSync(file, content, { flag: 'wx', mode: 0o644 });
    return file;
  };
  try {
    const sources = entries.map(({ path, abs }) => ({
      path: 'Ruddan/' + path.replace(/^app\/current\//, 'app/'), abs,
    }));
    sources.push(
      { path: 'Ruddan/ruddan.mjs', abs: join(root, 'scripts/runtime-start.mjs') },
      { path: 'Ruddan/runtime.json', abs: put('runtime.json', JSON.stringify({ target, links }) + '\n') },
      { path: 'Ruddan/SECURITY.md', abs: join(root, 'SECURITY.md') },
      { path: 'Ruddan/README.md', abs: join(root, 'scripts/runtime-guide.md') },
    );
    const { tar, files } = buildTar(sources.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const code = Buffer.from(await buildReceiver());
    const outputs = [[appName, gzipDeterministic(tar)], ['ruddan-receiver.mjs', code]];
    const checksum = outputs.map(([name, bytes]) => sha256(bytes) + '  ' + name + '\n').join('');
    for (const [name, bytes] of outputs) put(name, bytes);
    put('SHA256SUMS', checksum);
    for (const name of [...outputs.map(([name]) => name), 'SHA256SUMS']) {
      renameSync(join(stage, name), join(out, name));
    }
    return { target, files: files.length, archive: join(out, appName), receiver: join(out, 'ruddan-receiver.mjs') };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(JSON.stringify(await buildRuntime(), null, 2));
