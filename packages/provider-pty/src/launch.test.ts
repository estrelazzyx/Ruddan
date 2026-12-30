import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, readSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ptyCommand } from './launch.ts';

it('仅 macOS 核对控制终端，命令与参数始终分开传递', () => {
  const file = '/tmp/with spaces/node';
  const args = ['', '--', "a'b", 'who $HOME', 'a\nb', '*'];
  for (const platform of ['win32', 'linux'] as const) {
    assert.deepEqual(ptyCommand(file, args, platform), { file, args });
  }
  const darwin = ptyCommand(file, args, 'darwin');
  assert.deepEqual(darwin.args.slice(-args.length - 1), [file, ...args]);
  assert.equal(darwin.args[2]!.includes(file), false);
});

if (process.platform === 'darwin') {
  it('macOS · 已分配伪终端但没有控制终端时，原进程仍能收到一次 Ctrl-C', async () => {
    // 单独 openpty 并用 detached 会话继承从端，稳定制造“只有终端描述符”的启动条件。
    const pty = createRequire(import.meta.url)('node-pty') as {
      native: { open(cols: number, rows: number): { master: number; slave: number } };
    };
    const { master, slave } = pty.native.open(80, 25);
    const args = ['arg with spaces', 'a/b', '', '$(who)', 'a;b', '"quoted"'];
    const agent = `
      const timer = setTimeout(() => process.exit(99), 6500);
      process.on('SIGINT', () => { console.log('interrupted'); clearTimeout(timer); process.exitCode = 3; });
      console.log(JSON.stringify([process.pid, process.argv.slice(1)]));`;
    const command = ptyCommand(process.execPath, ['-e', agent, '--', ...args]);
    const child = spawn(command.file, command.args, { detached: true, stdio: [slave, slave, slave] });
    closeSync(slave);
    const done = new Promise<number | null>((resolve, reject) => {
      child.once('exit', resolve);
      child.once('error', reject);
    });
    const buffer = Buffer.alloc(2048);
    let text = '';
    const read = () => {
      try { text += buffer.toString('utf8', 0, readSync(master, buffer)); }
      catch (e) { if (!['EAGAIN', 'EIO'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    };
    try {
      const deadline = Date.now() + 5000;
      while (child.exitCode === null && !text.includes('\n') && Date.now() < deadline) { read(); await delay(10); }
      assert.deepEqual(JSON.parse(text.trim()), [child.pid, args]);
      writeSync(master, Buffer.from([3]));
      while (child.exitCode === null && Date.now() < deadline) { read(); await delay(10); }
      read();
      assert.equal(child.exitCode, 3, text);
      assert.equal(text.match(/interrupted/g)?.length, 1);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      closeSync(master);
      await done;
    }
  });
}
