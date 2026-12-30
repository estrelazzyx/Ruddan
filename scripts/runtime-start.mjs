// The extracted archive contains all runtime dependencies. Only the host Node.js is external.
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('./', import.meta.url));
const config = JSON.parse(readFileSync(join(base, 'runtime.json'), 'utf8'));
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 2)) throw new Error('请使用 Node.js 24.2 或更高版本。');
if (config.target !== process.platform + '-' + process.arch) {
  throw new Error('当前程序适用于 ' + config.target + '，请使用匹配本机系统和架构的版本。');
}

// Tar archives contain no pre-existing symlinks. Restore the same internal workspace
// links as npm. A checkout, global packages and a connection to npm are unnecessary.
const scope = join(base, 'app', 'node_modules', '@marina');
mkdirSync(scope, { recursive: true });
for (const [name, path] of Object.entries(config.links)) {
  if (!/^@marina\/[a-z][a-z0-9-]*$/.test(name) ||
      !['apps/', 'packages/'].some(prefix => path === prefix + name.slice(8))) {
    throw new Error('内部包目录记录无效。');
  }
  const entry = join(scope, name.slice(8));
  const target = join(base, 'app', path);
  try {
    if (!lstatSync(entry, { throwIfNoEntry: false })) {
      if (process.platform === 'win32') symlinkSync(target, entry, 'junction');
      else symlinkSync(relative(scope, target), entry, 'dir');
    }
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (!lstatSync(entry).isSymbolicLink() || realpathSync(entry) !== realpathSync(target)) {
    throw new Error('内部包路径已变化，请重新解压到空目录。');
  }
}

if (process.argv[2] === 'cli') {
  const { run } = await import('./app/apps/cli/src/main.ts');
  process.exitCode = await run(process.argv.slice(3), {
    out: line => process.stdout.write(line + '\n'),
    err: line => process.stderr.write(line + '\n'),
  });
} else {
  process.env.MARINA_DATA_DIR ||= join(base, '.data');
  await import('./app/apps/server/src/main.ts');
}
