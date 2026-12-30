// Tests execute only the self-contained archives from npm run build.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { appName } from './build-runtime.mjs';

const run = promisify(execFile);
const dist = join(import.meta.dirname, '../dist');
const receiver = 'ruddan-receiver.mjs';
const read = file => readFileSync(file, 'utf8');

async function unpack(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ruddan 运行包-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  await run('tar', ['-xzf', join(dist, appName), '-C', base]);
  const cwd = join(base, 'Ruddan');
  const env = { HOME: base, USERPROFILE: base, TMPDIR: base, PATH: process.env.PATH, MARINA_HOME: join(base, 'private') };
  if (process.platform === 'win32') Object.assign(env, { SystemRoot: process.env.SystemRoot, TEMP: base, TMP: base });
  return { cwd, env, timeout: 20000 };
}

async function start(options, check) {
  const { cwd, env } = options;
  const server = spawn(process.execPath, ['ruddan.mjs', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  server.stdout.on('data', chunk => { text += chunk; });
  server.stderr.on('data', chunk => { text += chunk; });
  const closed = once(server, 'close');
  try {
    for (let i = 0; i < 240 && server.exitCode === null; i++) {
      const url = /界面\s+(http:\/\/127\.0\.0\.1:\d+)/u.exec(text)?.[1];
      if (url) return await check(url);
      await sleep(50);
    }
    assert.fail('未能从解压目录启动服务 ' + text.slice(-1000));
  } finally {
    if (server.exitCode === null) server.kill('SIGTERM');
    const timer = setTimeout(() => server.kill('SIGKILL'), 7000);
    const [exit] = await closed.finally(() => clearTimeout(timer));
    if (process.platform !== 'win32') assert.equal(exit, 0, text.slice(-1000));
  }
}

test('运行包与独立收件机的校验值与输出文件一致', () => {
  const hashes = [appName, receiver].map(file =>
    createHash('sha256').update(readFileSync(join(dist, file))).digest('hex') + '  ' + file + '\n');
  assert.equal(read(join(dist, 'SHA256SUMS')), hashes.join(''));
});

test('移出仓库后启动、访问静态入口、使用 CLI、重启并保留环境', { timeout: 75000 }, async t => {
  const options = await unpack(t);
  const { cwd } = options;
  assert.equal(existsSync(join(cwd, '.data')), false);
  const identities = [];
  for (let round = 0; round < 2; round++) {
    await start(options, async url => {
      for (const path of ['/', '/?demo=1', '/marina-sw.js', '/manifest.webmanifest']) {
        const response = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 200);
        const local = path.startsWith('/m') ? path.slice(1) : 'index.html';
        assert.equal(await response.text(), read(join(cwd, 'app/apps/web/dist', local)));
      }
      const cli = await run(process.execPath, ['ruddan.mjs', 'cli', 'env', 'status', '--json'], {
        ...options, env: { ...options.env, MARINA_URL: url },
      });
      const info = JSON.parse(cli.stdout);
      const id = info.result?.environmentId ?? info.data?.environmentId ?? info.environmentId;
      assert.ok(id, JSON.stringify(info).slice(0, 450));
      identities.push(id);
      assert.ok(lstatSync(join(cwd, '.data/marina.db')).isFile());
    });
  }
  assert.equal(identities[0], identities[1]);
  assert.equal(existsSync(join(cwd, 'app/.data')), false);
});

test('收件机可单独运行，不需要源码或 node_modules', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ruddan-receiver-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(join(dist, receiver), join(cwd, receiver));
  const { stdout, stderr } = await run(process.execPath, [receiver, '--help'], { cwd, timeout: 12000 });
  assert.match(stdout + stderr, /--check/);
  assert.equal(existsSync(join(cwd, 'node_modules')), false);
});

test('架构不符或包目录被替换时不启动程序', async t => {
  const options = await unpack(t);
  const { cwd } = options;
  const file = join(cwd, 'runtime.json');
  const config = read(file);
  writeFileSync(file, JSON.stringify({ target: 'other' }));
  await assert.rejects(run(process.execPath, ['ruddan.mjs', '--help'], options), /匹配本机/);
  writeFileSync(file, config);
  const dir = join(cwd, 'app/node_modules/@marina');
  mkdirSync(dir, { recursive: true });
  symlinkSync(cwd, join(dir, 'contracts'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(run(process.execPath, ['ruddan.mjs', '--help'], options), /内部包路径已变化/);
});
