import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ensureHostDirectories, ensureToken, hasHostMarker, readToken, terminalHostPaths } from './paths.ts';

it('FR-TRM-08 重启时用 Windows 宿主的进程标记判断是否尝试接回，无需管道文件', t => {
  const tmp = tempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const paths = terminalHostPaths(tmp, 'win32');
  assert.equal(hasHostMarker(paths, 'win32'), false);
  writeFileSync(paths.pidPath, String(process.pid));
  assert.equal(hasHostMarker(paths, 'win32'), true);
  const unix = { ...paths, socketPath: join(tmp, 'unix.sock') };
  assert.equal(hasHostMarker(unix, 'linux'), false);
  writeFileSync(unix.socketPath, '');
  assert.equal(hasHostMarker(unix, 'linux'), true);
});

it('FR-TRM-08 只为 Windows 的数据文件预建目录，命名管道不接受文件系统操作', t => {
  const tmp = tempDir();
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const socketPath = join(tmp, 'pipe', 'host');
  const tokenPath = join(tmp, 'data', 'host.token');
  ensureHostDirectories({ socketPath, tokenPath }, 'win32');
  assert.equal(existsSync(join(tmp, 'pipe')), false);
  assert.equal(statSync(join(tmp, 'data')).isDirectory(), true);
  ensureHostDirectories({ socketPath, tokenPath }, 'linux');
  assert.equal(statSync(join(tmp, 'pipe')).isDirectory(), true);
});

it('FR-TRM-08 同一 Windows 数据目录得到稳定的本机管道名，名称不包含用户路径', () => {
  const address = (dir: string) => terminalHostPaths(dir, 'win32').socketPath;
  const local = address('C:\\Users\\测试 账号\\Ruddan');
  assert.match(local, /^\\\\\.\\pipe\\marina-term-host-[\da-f]{64}$/);
  assert.equal(local, address('c:/Users/测试 账号/Ruddan/.'));
  assert.notEqual(local, address('D:\\Users\\测试 账号\\Ruddan'));
});

const mode = (path: string): number => statSync(path).mode & 0o777;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'th-paths-'));
}

describe('宿主的几个文件', () => {
  it('默认都放在数据目录里', () => {
    const paths = terminalHostPaths('/data/marina');
    assert.equal(paths.socketPath, '/data/marina/term-host.sock');
    assert.equal(paths.tokenPath, '/data/marina/term-host.token');
    assert.equal(paths.pidPath, '/data/marina/term-host.pid');
    assert.equal(paths.logPath, '/data/marina/term-host.log');
  });

  it('数据目录太深、套接字放不进去时，改放到运行时目录，名字由数据目录决定', () => {
    const deep = `/${'a-very-long-segment'.repeat(8)}/marina`;
    const direct = join(deep, 'term-host.sock');
    assert.ok(Buffer.byteLength(direct) > 100, '前提：这个路径确实放不下');
    const paths = terminalHostPaths(deep);
    assert.notEqual(paths.socketPath, direct);
    assert.equal(paths.socketPath, terminalHostPaths(deep).socketPath, '双方不用商量也能算出同一个路径');
    assert.notEqual(paths.socketPath, terminalHostPaths(`${deep}-2`).socketPath, '不同数据目录不会撞名');
    assert.equal(paths.tokenPath, join(deep, 'term-host.token'), '令牌仍然只在数据目录里');
  });

  it('路径里的多字节字符按字节算长度', () => {
    const wide = `/${'中文'.repeat(18)}`;
    // 36 个汉字是 108 字节，超限；按字符数只有 37，不会超限。
    assert.ok(wide.length < 100 && Buffer.byteLength(wide) > 100);
    assert.notEqual(terminalHostPaths(wide).socketPath, join(wide, 'term-host.sock'));
  });

  it('FR-TRM-07 数据目录、临时目录都很深时，宿主仍有能监听的短路径', () => {
    const data = '/' + '项目'.repeat(18);
    const normal = terminalHostPaths(data, 'darwin', '/run/user/90');
    assert.match(normal.socketPath, /^\/run\/user\/90\/marina-term-host-[a-f0-9]{16}\.sock$/);
    for (const runtime of ['/' + 'a'.repeat(77), '/' + '临时'.repeat(30), 'relative']) {
      const paths = terminalHostPaths(data, 'darwin', runtime);
      assert.ok(Buffer.byteLength(paths.socketPath) <= 100);
      assert.ok(paths.socketPath.startsWith('/'));
      assert.equal(terminalHostPaths(data, 'darwin', runtime).socketPath, paths.socketPath);
      assert.notEqual(terminalHostPaths(data + '2', 'darwin', runtime).socketPath, paths.socketPath);
      assert.equal(paths.tokenPath, normal.tokenPath);
      assert.equal(paths.pidPath, normal.pidPath);
    }
  });
});

describe('令牌', () => {
  it('没有就建一个，权限只有本用户可读写', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'term-host.token');
      assert.equal(readToken(path), null);
      const token = ensureToken(path);
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.equal(mode(path), 0o600);
      assert.equal(readToken(path), token, '读回来去掉首尾空白');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('已经存在就用现成的，不覆盖', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'term-host.token');
      writeFileSync(path, 'earlier-token\n');
      assert.equal(ensureToken(path), 'earlier-token');
      assert.equal(readFileSync(path, 'utf8'), 'earlier-token\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('内容为空的文件当作没有，会被换成新的', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'term-host.token');
      writeFileSync(path, '  \n');
      assert.equal(readToken(path), null);
      assert.notEqual(ensureToken(path), '');
      assert.ok(readToken(path) !== null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('权限被放宽过的令牌文件会被收回 0600', () => {
    const dir = tempDir();
    try {
      const path = join(dir, 'term-host.token');
      writeFileSync(path, 'leaky\n');
      chmodSync(path, 0o644);
      assert.equal(mode(path), 0o644);
      ensureToken(path);
      assert.equal(mode(path), 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('目录不存在时读不到令牌，也不报错', () => {
    assert.equal(readToken(join(tempDir(), 'missing', 'token')), null);
    assert.equal(existsSync(join(tempDir(), 'missing')), false);
  });
});
