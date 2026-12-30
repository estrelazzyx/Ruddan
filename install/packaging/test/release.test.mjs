// 发行包工具的测试。真实的起进程、真实的 curl、真实的系统 tar，全程只连本机的回环地址。
// 设 MARINA_PACKAGING_E2E=1 开启完整安装。MARINA_PACKAGING_CACHE 可指定含 _cacache 的离线缓存。
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelease, collectFiles, gzipDeterministic, sha256 } from '../lib/archive.mjs';
import { keygen, loadPrivateKey, loadPublicKey, renderBootstrap, renderFormula, signTarball, VERIFY_SOURCE_JS, verifyTarball } from '../release.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGING = resolve(HERE, '..');
const MARINA = resolve(PACKAGING, '..', '..');
const NODE_ROOT = resolve(dirname(process.execPath), '..');
const VERSION = '9.9.9-test';

/** 这个文件建过的临时目录。每个用例结束后统一删掉（里面可能有整份 Node，两百兆一个）。 */
const CREATED = [];

function temp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `marina-packaging-${prefix}-`));
  CREATED.push(dir);
  return dir;
}

afterEach(() => {
  if (process.env.MARINA_PACKAGING_KEEP === '1') return;
  for (const dir of CREATED.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function write(dir, path, text) {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** 让安装脚本以为私有 Node 已经装好了：把正在运行的这份 Node 链接过去（版本正好是它要的那个），省得联网下载。 */
function seedRuntime(home) {
  mkdirSync(join(home, 'runtime'), { recursive: true });
  symlinkSync(NODE_ROOT, join(home, 'runtime', 'node'), 'dir');
}

/** 起一个只服务 out 目录的本地静态服务。 */
function serve(out) {
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? '/').replace(/^\/dl\//, '/').slice(1));
    const file = resolve(out, name);
    if (!file.startsWith(`${resolve(out)}/`) || !existsSync(file) || name.includes('\0')) {
      response.statusCode = 404;
      response.end('not found');
      return;
    }
    response.end(readFileSync(file));
  });
  return new Promise((resolveReady) => {
    server.listen(0, '127.0.0.1', () => resolveReady({ server, port: server.address().port }));
  });
}

function cli(args, env = {}) {
  const result = spawnSync(process.execPath, [join(PACKAGING, 'release.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * 起一个进程并等它结束。下载服务跑在本进程里，所以这里必须用异步的 spawn：
 * 用同步方式会把事件循环堵住，服务永远应答不了，curl 就一直等。
 * 超时或出错时把整个进程组杀掉，不留残余进程。
 */
function run(command, args, { input, env, timeout = 60_000 } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let finished = false;
    const finish = (status) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveRun({ status, output });
    };
    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish('timeout');
    }, timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/** 像 curl | sh 那样把安装脚本喂给 sh。 */
function pipeInstall(script, args, env = {}, home = '') {
  return run('sh', ['-s', '--', ...args], {
    input: script,
    env: { PATH: process.env.PATH, HOME: home || process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
  });
}

function releases(home) {
  const dir = join(home, 'app', 'releases');
  return existsSync(dir) ? readdirSync(dir) : [];
}

/**
 * 准备一套：钥匙、发行包、安装脚本，以及正在运行的本地下载服务。
 * 服务先起来占住端口，安装脚本里的地址用的就是这个端口。用完调用 close()。
 */
async function makeRelease() {
  const keys = temp('keys');
  const out = temp('out');
  const generated = cli(['keygen', '--out', keys]);
  assert.equal(generated.status, 0, generated.stderr);
  const { server, port } = await serve(out);
  const built = cli(['build', '--out', out, '--source', MARINA, '--version', VERSION, '--base-url', `http://127.0.0.1:${port}/dl`, '--sign-key', join(keys, 'ruddan-release.ed25519'), '--homepage', 'https://example.com/ruddan']);
  assert.equal(built.status, 0, built.stderr);
  const close = () => {
    server.closeAllConnections();
    server.close();
  };
  return {
    keys,
    out,
    port,
    close,
    publicKey: readFileSync(join(keys, 'ruddan-release.ed25519.pub'), 'utf8').trim(),
    tarball: join(out, `ruddan-${VERSION}.tar.gz`),
    bootstrap: join(out, `ruddan-install-${VERSION}.sh`),
  };
}

test('FR-INS-01 经符号链接调用发行工具时不会静默跳过入口', () => {
  const bin = join(temp('entry'), 'package.mjs');
  symlinkSync(join(PACKAGING, 'release.mjs'), bin);
  const result = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.match(result, /release\.mjs build/);
});

test('FR-INS-01：发行包可复现，不含依赖、构建产物与 .env，带清单，系统能解开', async () => {
  const out = temp('out');
  // 正在编辑的工作区可能在两次压缩之间发生变化。只取一次真实发行输入，两个构建都使用这份副本。
  const snapshot = temp('source');
  const { entries } = collectFiles(MARINA);
  assert.ok(!entries.some((entry) => /node_modules|\/dist\/|(^|\/)\.env$/.test(entry.path)));
  for (const entry of entries) {
    const destination = join(snapshot, entry.path);
    if (entry.directory) mkdirSync(destination, { recursive: true });
    else copyFileSync(entry.abs, destination);
  }
  const metadata = { name: 'marina', version: '1.0.0', builtAt: '2026-01-01T00:00:00.000Z' };
  const first = buildRelease(snapshot, metadata);
  const second = buildRelease(snapshot, metadata);
  assert.equal(first.files.length, entries.filter(e => !e.directory).length);
  assert.deepEqual(second.files, first.files);
  assert.equal(sha256(first.tarball), sha256(second.tarball));
  assert.ok(first.tarball.length > 100_000);

  writeFileSync(join(out, 'a.tgz'), first.tarball);
  execFileSync('tar', ['-xzf', join(out, 'a.tgz'), '-C', out]);
  const manifest = JSON.parse(readFileSync(join(out, 'RELEASE.json'), 'utf8'));
  assert.equal(manifest.format, 1);
  assert.equal(manifest.name, 'marina');
  assert.equal(manifest.version, '1.0.0');
  assert.equal(manifest.files.length, first.files.length);
  let checked = 0;
  for (const file of manifest.files) {
    assert.ok(existsSync(join(out, file.path)), file.path);
    const content = readFileSync(join(out, file.path));
    assert.equal(sha256(content), file.sha256, file.path);
    assert.equal(content.length, file.size, file.path);
    checked += 1;
  }
  assert.ok(checked > 300, `只核对了 ${checked} 个文件`);
  // 解出来的每个文件都在清单里（除了清单自己）。
  const listed = new Set(manifest.files.map((file) => file.path));
  const listing = execFileSync('tar', ['-tzf', join(out, 'a.tgz')], { encoding: 'utf8' }).split('\n').filter((path) => path && !path.endsWith('/') && path !== 'RELEASE.json');
  assert.equal(listing.length, listed.size);
  // gzip 头里没有时间与文件名。
  assert.equal(first.tarball.subarray(4, 8).readUInt32LE(0), 0);
});

test('打包：排除规则、长路径、链接', () => {
  const src = temp('src');
  write(src, 'package.json', '{}');
  write(src, 'node_modules/x/index.js', 'x');
  write(src, 'apps/web/dist/index.html', 'built');
  write(src, 'dist/darwin-arm64/ruddan', 'compiled');
  write(src, 'COORDINATION.md', 'private');
  write(src, '.ruddan/host', 'settings');
  write(src, 'storage.sqlite3-wal', 'private');
  write(src, 'apps/desktop/resources/marina', 'embedded');
  write(src, 'apps/desktop/src-tauri/gen/schemas/desktop-schema.json', '{}');
  write(src, 'apps/desktop/src-tauri/target/release/marina', 'executable');
  write(src, 'apps/desktop-macos/build/Ruddan.app/Contents/MacOS/Ruddan', 'native');
  write(src, 'packages/ui/src/dist/keep.ts', 'source');
  write(src, '.env', 'SECRET=1');
  write(src, '.config/.env.production', 'SECRET=1');
  write(src, '.npmrc', 'offline=true');
  write(src, '.env.example', 'KEY=');
  write(src, 'deploy/server.key', '-----BEGIN-----');
  write(src, 'README.md', 'hi');
  write(src, 'bin/run.sh', '#!/bin/sh\necho hi\n');
  chmodSync(join(src, 'bin/run.sh'), 0o755);
  const long = join('a', 'b', ...Array.from({ length: 6 }, () => 'a-very-long-directory-name-indeed'), 'x'.repeat(80), 'file.ts');
  write(src, long, 'long path');
  const { entries, excluded } = collectFiles(src);
  assert.deepEqual(
    entries.filter((entry) => !entry.directory).map((entry) => entry.path),
    ['.env.example', 'README.md', long, 'bin/run.sh', 'package.json', 'packages/ui/src/dist/keep.ts'],
  );
  // 被排除的目录（依赖、构建产物）整个不算；只记下被排除的文件。
  assert.deepEqual(excluded.toSorted(), ['.config/.env.production', '.env', '.npmrc', 'COORDINATION.md', 'deploy/server.key', 'storage.sqlite3-wal']);

  const { tarball, files } = buildRelease(src, { name: 'x', version: '0', builtAt: 'x' });
  assert.equal(sha256(tarball), sha256(buildRelease(src, { name: 'x', version: '0', builtAt: 'x' }).tarball));
  const out = temp('out');
  writeFileSync(join(out, 'a.tgz'), tarball);
  execFileSync('tar', ['-xzf', join(out, 'a.tgz'), '-C', out]);
  assert.equal(readFileSync(join(out, long), 'utf8'), 'long path');
  assert.equal(readFileSync(join(out, 'bin/run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
  assert.equal(files.find((file) => file.path === 'bin/run.sh').mode, '755');
  assert.equal(files.find((file) => file.path === 'README.md').mode, '644');
  // 两种长度的路径：一种能拆进前缀，一种要用 pax 头。
  assert.ok(long.length > 255);

  mkdirSync(join(src, 'linked'));
  symlinkSync('README.md', join(src, 'linked', 'readme'));
  assert.throws(() => collectFiles(src), /源码里有链接/);
});

test('FR-INS-06：签名与验签——改一个字节就验不过，换一把钥匙也验不过', () => {
  const keys = temp('keys');
  const generated = cli(['keygen', '--out', keys]);
  assert.equal(generated.status, 0, generated.stderr);
  const privatePath = join(keys, 'ruddan-release.ed25519');
  assert.equal((execFileSync('stat', ['-f', '%Lp', privatePath]).toString()).trim(), '600');
  // 不覆盖已有的钥匙。
  assert.notEqual(cli(['keygen', '--out', keys]).status, 0);

  const data = gzipDeterministic(Buffer.from('release bytes'));
  const privateKey = loadPrivateKey(privatePath);
  const publicKey = loadPublicKey(readFileSync(`${privatePath}.pub`, 'utf8'));
  const signature = signTarball(data, privateKey);
  assert.equal(signature, signTarball(data, privateKey));
  const file = join(keys, 'marina-test.tar.gz');
  writeFileSync(file, data);
  writeFileSync(`${file}.sig`, `${signature}\n`);
  assert.deepEqual(verifyTarball(file, { sha256: sha256(data), publicKey }), []);

  const tampered = Buffer.from(data);
  tampered[tampered.length - 3] ^= 1;
  writeFileSync(file, tampered);
  const problems = verifyTarball(file, { sha256: sha256(data), publicKey });
  assert.deepEqual(problems.toSorted(), ['校验值不符', '签名核验未通过（文件、签名与公钥对不上）']);
  assert.deepEqual(verifyTarball(file, { sha256: sha256(tampered), publicKey }), ['签名核验未通过（文件、签名与公钥对不上）']);

  const other = temp('other');
  cli(['keygen', '--out', other]);
  writeFileSync(file, data);
  assert.deepEqual(verifyTarball(file, { publicKey: loadPublicKey(readFileSync(join(other, 'ruddan-release.ed25519.pub'), 'utf8')) }), ['签名核验未通过（文件、签名与公钥对不上）']);
  rmSync(`${file}.sig`);
  assert.deepEqual(verifyTarball(file, { publicKey }), [`找不到签名文件 ${file}.sig`]);
});

test('FR-INS-01：安装脚本自带校验值与签名，语法正确，用法能打印', async () => {
  const release = await makeRelease();
  try {
    const script = readFileSync(release.bootstrap, 'utf8');
    assert.ok(script.startsWith('#!/bin/sh\n'));
    // security-allow(plain-http): 断言的是测试里本机回环地址上的下载服务
    assert.match(script, new RegExp(`^MARINA_SOURCE='http://127\\.0\\.0\\.1:${release.port}/dl/ruddan-${VERSION}\\.tar\\.gz'$`, 'm'));
    assert.match(script, /^MARINA_SHA256='[0-9a-f]{64}'$/m);
    assert.match(script, /^MARINA_SIGNATURE='[A-Za-z0-9+/=]+'$/m);
    assert.ok(script.includes(`MARINA_PUBLIC_KEY='${release.publicKey}'`));
    execFileSync('sh', ['-n', release.bootstrap]);
    execFileSync('sh', ['-n', join(MARINA, 'install', 'install.sh')]);
    const help = spawnSync('sh', [release.bootstrap, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Ruddan 一条命令安装/);
    // 校验清单与 formula 也生成了。
    assert.equal(readFileSync(join(release.out, 'SHA256SUMS'), 'utf8'), `${sha256(readFileSync(release.tarball))}  ruddan-${VERSION}.tar.gz\n`);
    execFileSync('ruby', ['-c', join(release.out, 'homebrew', 'ruddan.rb')]);
    const formula = readFileSync(join(release.out, 'homebrew', 'ruddan.rb'), 'utf8');
    assert.match(formula, new RegExp(`sha256 "${sha256(readFileSync(release.tarball))}"`));
    assert.match(formula, /version "9\.9\.9-test"/);
    // verify 子命令。
    const verified = cli(['verify', release.tarball, '--sha256', sha256(readFileSync(release.tarball)), '--public-key', release.publicKey]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.notEqual(cli(['verify', release.tarball, '--sha256', '0'.repeat(64)]).status, 0);
  } finally {
    release.close();
  }
});

test('FR-INS-06：从地址下载的程序副本核验不过就不安装；固定的校验值不能被环境变量覆盖', async () => {
  const release = await makeRelease();
  const { port } = release;
  // 反面用例用不带固定值的原始脚本，校验值与签名通过环境变量给。
  // 生成的安装脚本会把这几样写死，拿它做反面用例是覆盖不了的（见本用例最后一项）。
  const plain = readFileSync(join(MARINA, 'install', 'install.sh'), 'utf8');
  const url = (name) => `http://127.0.0.1:${port}/dl/${name}`;
  const install = (home, source, pins = {}) =>
    run('sh', ['-s', '--', '--home', home, '--no-start', '--no-path'], {
      input: plain,
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR, MARINA_SOURCE: source, ...pins },
    });
  const freshHome = () => {
    const home = temp('home');
    seedRuntime(home);
    return home;
  };
  try {
    const tarball = readFileSync(release.tarball);
    const digest = sha256(tarball);
    const signature = readFileSync(`${release.tarball}.sig`, 'utf8').trim();
    const publicKey = release.publicKey;
    const tampered = Buffer.from(tarball);
    tampered[tampered.length - 5] ^= 1;
    writeFileSync(join(release.out, 'tampered.tar.gz'), tampered);

    // 1. 没给校验值也没给签名：拒绝。
    const none = await install(freshHome(), url(`ruddan-${VERSION}.tar.gz`));
    assert.notEqual(none.status, 0);
    assert.match(none.output, /没有可以核对的校验值或签名/);

    // 2. 校验值不符：拒绝。
    // 顺带一个事实：只改 gzip 尾部的校验和，系统 tar 照样能解开（它读到归档结束标记就停了，不看 CRC）。
    // 所以完整性只能靠 SHA256 与签名，不能指望压缩格式自带的校验。
    const badHash = await install(freshHome(), url('tampered.tar.gz'), { MARINA_SHA256: digest });
    assert.notEqual(badHash.status, 0, badHash.output);
    assert.match(badHash.output, /校验值不符/);
    assert.ok(!badHash.output.includes('签名核对通过'));

    // 3. 校验值对得上、签名却是另一个文件的：拒绝。
    const otherSignature = signTarball(Buffer.from('something else'), loadPrivateKey(join(release.keys, 'ruddan-release.ed25519')));
    const badSignature = await install(freshHome(), url('tampered.tar.gz'), { MARINA_SHA256: sha256(tampered), MARINA_SIGNATURE: otherSignature, MARINA_PUBLIC_KEY: publicKey });
    assert.notEqual(badSignature.status, 0);
    assert.match(badSignature.output, /签名核对未通过/);

    // 4. 给了签名却没给公钥：拒绝。
    const noKey = await install(freshHome(), url(`ruddan-${VERSION}.tar.gz`), { MARINA_SIGNATURE: signature, MARINA_PUBLIC_KEY: '' });
    assert.notEqual(noKey.status, 0);
    assert.match(noKey.output, /给了签名但没有给公钥/);

    // 5. 包里有链接、或者有指向外面的路径：即使校验值对得上也不解压。
    const evil = temp('evil');
    mkdirSync(join(evil, 'root', 'link'), { recursive: true });
    symlinkSync('/etc', join(evil, 'root', 'link', 'etc'));
    execFileSync('tar', ['-czf', join(evil, 'with-link.tar.gz'), '-C', join(evil, 'root'), '.']);
    writeFileSync(join(evil, 'with-dotdot.tar.gz'), buildTarWithDotDot());
    for (const [name, pattern] of [
      ['with-link.tar.gz', /里有链接/],
      ['with-dotdot.tar.gz', /指向解压目录之外的路径/],
    ]) {
      const bytes = readFileSync(join(evil, name));
      writeFileSync(join(release.out, name), bytes);
      const home = freshHome();
      const result = await install(home, url(name), { MARINA_SHA256: sha256(bytes) });
      assert.notEqual(result.status, 0, `${name}: ${result.output}`);
      assert.match(result.output, pattern);
      assert.deepEqual(releases(home), []);
    }

    // 6. 显式放弃核验：越过核验这一关。给的根本不是包，所以随后在解压时失败退出。
    writeFileSync(join(release.out, 'garbage.tar.gz'), 'this is not an archive at all\n');
    const unverified = await install(freshHome(), url('garbage.tar.gz'), { MARINA_ALLOW_UNVERIFIED: '1' });
    assert.notEqual(unverified.status, 0, unverified.output);
    assert.match(unverified.output, /解不开/);
    assert.match(unverified.output, /没有核对程序副本的完整性就安装/);
    assert.ok(!unverified.output.includes('没有可以核对的校验值或签名'));

    // 7. 生成的安装脚本把地址、校验值、签名、公钥写死。
    const script = readFileSync(release.bootstrap, 'utf8');
    for (const name of ['MARINA_SOURCE', 'MARINA_SHA256', 'MARINA_SIGNATURE', 'MARINA_PUBLIC_KEY']) {
      assert.match(script, new RegExp(`^${name}='[^']+'$`, 'm'), `${name} 应当在脚本开头无条件赋值`);
    }
    // 行为上也验证一遍：把固定地址上的包换成改动过的，同时在环境变量里给出与它相符的校验值、签名和另一把公钥。
    // 如果环境变量能覆盖，这个改动过的包就会被装上；实际上它被拒绝，说明脚本只认自己写死的那一套。
    const attacker = temp('attacker');
    cli(['keygen', '--out', attacker]);
    const attackerKey = loadPrivateKey(join(attacker, 'ruddan-release.ed25519'));
    renameSync(release.tarball, `${release.tarball}.real`);
    writeFileSync(release.tarball, tampered);
    try {
      const forged = await run('sh', ['-s', '--', '--home', freshHome(), '--no-start', '--no-path'], {
        input: script,
        env: {
          PATH: process.env.PATH,
          HOME: freshHome(),
          TMPDIR: process.env.TMPDIR,
          MARINA_SOURCE: url('tampered.tar.gz'),
          MARINA_SHA256: sha256(tampered),
          MARINA_SIGNATURE: signTarball(tampered, attackerKey),
          MARINA_PUBLIC_KEY: readFileSync(join(attacker, 'ruddan-release.ed25519.pub'), 'utf8').trim(),
        },
      });
      assert.notEqual(forged.status, 0, forged.output);
      assert.ok(forged.output.includes(`从 ${url(`ruddan-${VERSION}.tar.gz`)} 下载`), forged.output);
      assert.match(forged.output, /校验值不符/);
    } finally {
      rmSync(release.tarball);
      renameSync(`${release.tarball}.real`, release.tarball);
    }
  } finally {
    release.close();
  }
});

/** 一个条目名以 ../ 开头的包：直接按 ustar 格式手写，系统 tar 不让建这种包。 */
function buildTarWithDotDot() {
  const content = Buffer.from('x');
  const header = Buffer.alloc(512);
  header.write('../escape.txt', 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write('00000000001\0', 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return gzipDeterministic(Buffer.concat([header, content, Buffer.alloc(511), Buffer.alloc(1024)]));
}

test('FR-INS-01 本地安装保留源码，跳过本机数据、配置和上一次的构建产物', async () => {
  const source = temp('local');
  const home = temp('home');
  const scratch = temp('scratch');
  seedRuntime(home);
  write(source, 'package.json', '{}');
  write(source, 'install/install.mjs', 'console.log("copied")');
  write(source, 'apps/web/src/app.ts', 'export {}');
  const unwanted = [
    '.env.local', '.npmrc', '.data/db.sqlite', 'node_modules/test/package.json', 'apps/web/dist/index.html',
    'apps/desktop/resources/marina', 'apps/desktop/src-tauri/target/debug/marina',
    'apps/desktop/src-tauri/gen/schemas/demo.json', 'apps/desktop-macos/build/Ruddan.app/test',
  ];
  for (const file of unwanted) write(source, file, 'old');
  const result = await run('sh', [join(MARINA, 'install/install.sh'), '--source', source, '--home', home, '--no-path', '--no-start'], {
    env: { HOME: home, TMPDIR: scratch, PATH: process.env.PATH },
  });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /copied/);
  const copy = join(home, 'app/releases', releases(home)[0]);
  assert.equal(readFileSync(join(copy, 'apps/web/src/app.ts'), 'utf8'), 'export {}');
  for (const file of unwanted) {
    assert.equal(existsSync(join(copy, file)), false, file);
    assert.equal(readFileSync(join(source, file), 'utf8'), 'old');
  }
  assert.deepEqual(readdirSync(scratch).filter(file => file.startsWith('marina-install.')), []);
});

test('FR-INS-01 本地安装保留源码目录内的独立安装，失败时只清除尚未切换的新副本', async () => {
  const source = temp('local');
  const home = join(source, '测试 安装');
  const scratch = temp('scratch');
  seedRuntime(home);
  write(home, 'app/releases/prior/marker', 'old');
  symlinkSync('releases/prior', join(home, 'app/current'));
  write(source, 'package.json', '{}');
  const install = () => run('sh', [join(MARINA, 'install/install.sh'), '--source', source, '--home', home, '--no-path', '--no-start'], {
    env: { HOME: home, TMPDIR: scratch, PATH: process.env.PATH },
  });
  write(source, 'install/install.mjs', 'process.exit(19)');
  assert.equal((await install()).status, 19);
  assert.deepEqual(releases(home), ['prior']);
  assert.equal(readFileSync(join(home, 'app/current/marker'), 'utf8'), 'old');
  write(source, 'install/install.mjs', `
    import { unlinkSync, symlinkSync } from 'node:fs';
    const current = process.argv[3] + '/app/current';
    unlinkSync(current);
    symlinkSync(process.argv[5], current);
    process.exit(20);
  `);
  assert.equal((await install()).status, 20);
  assert.equal(releases(home).length, 2);
  assert.ok(existsSync(join(home, 'app/current/install/install.mjs')));
  assert.ok(!existsSync(join(home, 'app/current/测试 安装')));
  assert.deepEqual(readdirSync(scratch).filter(file => file.startsWith('marina-install.')), []);
});

test('FR-INS-01 经管道安装后，启动器、网页与原生终端均可用', { skip: process.env.MARINA_PACKAGING_E2E !== '1' }, async () => {
  const release = await makeRelease();
  const { port } = release;
  try {
    const home = temp('home');
    seedRuntime(home);
    const scratch = temp('scratch');
    const env = { PATH: process.env.PATH, HOME: home, TMPDIR: scratch };
    // 可选的离线安装复验。只复制专用缓存的包内容与索引，原目录不被 npm 写入。
    const cache = process.env.MARINA_PACKAGING_CACHE;
    if (cache) {
      cpSync(join(cache, '_cacache'), join(home, 'runtime', 'npm-cache', '_cacache'), {
        recursive: true, mode: constants.COPYFILE_FICLONE, filter: path => !lstatSync(path).isSymbolicLink(),
      });
      env.npm_config_offline = 'true';
    }
    // 使用正式安装选项，界面构建和已安装的终端都要可用。
    const result = await run('sh', ['-c', `curl -fsSL http://127.0.0.1:${port}/dl/ruddan-install-${VERSION}.sh | sh -s -- --home "$HOME" --no-start --no-path`], {
      env,
      timeout: 300_000,
    });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /SHA256 核对通过/);
    assert.match(result.output, /签名核对通过/);
    assert.deepEqual(readdirSync(scratch).filter(file => file.startsWith('marina-install.')), []);
    assert.ok(existsSync(join(home, 'bin', 'marina')));
    assert.ok(existsSync(join(home, 'bin', 'ruddan')));
    const current = join(home, 'app', 'current', 'RELEASE.json');
    assert.equal(JSON.parse(readFileSync(current, 'utf8')).name, 'ruddan');
    assert.equal(JSON.parse(readFileSync(current, 'utf8')).version, VERSION);
    assert.equal(releases(home).length, 1);
    const cwd = dirname(current);
    assert.match(readFileSync(join(cwd, 'apps/web/dist/index.html'), 'utf8'), /<!doctype html>/i);
    // 在安装副本中创建真实 PTY，避免误用开发目录里的模块或可执行文件。
    const terminal = spawnSync(join(home, 'runtime/node/bin/node'), ['--input-type=commonjs', '-e', [
      "const pty = require('node-pty').spawn('/bin/sh', ['-c', 'echo MARINA_PTY_READY'], { env:process.env, cwd:process.cwd() })",
      'pty.onData(text => process.stdout.write(text))',
      'pty.onExit(({ exitCode }) => { process.exitCode = exitCode })',
    ].join('\n')], { cwd, encoding: 'utf8', timeout: 15_000, env: { HOME: home, PATH: '/usr/bin:/bin' } });
    assert.equal(terminal.status, 0, terminal.error?.message || terminal.stderr);
    assert.match(terminal.stdout, /MARINA_PTY_READY/);
    // 装好的启动器能回答 status。
    const status = spawnSync(join(home, 'bin', 'marina'), ['status'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
    assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`);
    const command = (name, ...args) => execFileSync(join(home, 'bin', name), args, {
      encoding: 'utf8', timeout: 35_000, env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: scratch, LANG: 'en_US.UTF-8' },
    });
    const installed = (...args) => command('ruddan', ...args);
    assert.equal(installed('status'), status.stdout);
    assert.match(installed('help'), /^Ruddan/);
    assert.match(installed('help', 'env'), /ruddan env/);
    // 两个入口交替调用。相同进程号、环境标识和访问地址都核对，退出仍可从旧命令完成。
    try {
      installed('start');
      const pidFile = join(home, 'run/server.pid');
      const pid = readFileSync(pidFile, 'utf8');
      const url = 'http://127.0.0.1:' + readFileSync(join(home, 'run/server.port'), 'utf8').trim();
      assert.ok(command('marina', 'start').includes(url));
      assert.equal(readFileSync(pidFile, 'utf8'), pid);
      const currentEnv = JSON.parse(installed('env', 'status', '--json')).data;
      const previousEnv = JSON.parse(command('marina', 'env', 'status', '--json')).data;
      assert.ok(currentEnv.environmentId);
      assert.equal(currentEnv.environmentId, previousEnv.environmentId);
      assert.equal(currentEnv.pid, Number(pid));
    } finally {
      command('marina', 'stop');
    }
    assert.match(installed('status'), /未运行/);
  } finally {
    release.close();
  }
});
