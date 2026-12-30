import { join } from 'node:path';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { realpathSync, writeFileSync } from 'node:fs';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { createApp } from '../src/app.ts';
import { dispatch } from '../src/rpc.ts';
import { scratch } from '../src/workspace/test-helpers.ts';
import { createLiveTransport } from '../../web/src/lib/live-transport.ts';
import { waitFor } from './helpers.ts';
import { FakeAdapter } from './fake-adapter.ts';

it('FR-TRM-01、03、05、06、07 用户 Shell 独立于智能体，切换滚屏、断线重接、主服务重启和关闭', async t => {
  const tmp = scratch('host-shell');
  const dir = realpathSync(tmp.dir);
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const fake = new FakeAdapter();
  const sockets: WebSocket[] = [];
  let text = '';
  let ended = '';
  let resets = 0;
  const wait = (f: () => boolean, msg: string) => waitFor(f, msg, 15000);
  const boot = async () => {
    const app = createApp({ dataDir: dir, adapters: new Map([['fake', fake]]), knownBinaries: [] });
    const { url } = await app.listen(0);
    const client = createLiveTransport({ url: url.replace('http:', 'ws:') + '/rpc', socketFactory: address => {
      const socket = new WebSocket(address);
      sockets.push(socket);
      return socket;
    } });
    client.subscribe(event => {
      if (event.type === 'terminal.ended') ended = event.terminalId;
      if (event.type !== 'terminal.output' || event.session !== 'user') return;
      if (event.reset) { text = ''; resets++; }
      text += Buffer.from(event.dataBase64, 'base64').toString();
    });
    return { client, app, async close() { client.dispose(); await app.close(); } };
  };
  let server = await boot();
  try {
    const { thread } = await server.client.call('thread.create', { driverId: 'fake', command: [process.execPath], cwd: dir });
    const threadId = thread.id;
    const user = { threadId, session: 'user' as const };
    const open = () => server.client.call('terminal.open', user);
    const write = (data: string) => server.client.call('terminal.input', { ...user, data });
    const first = await open();
    const terminalId = first.terminalId!;
    assert.ok(terminalId);
    const active = async () => (await server.client.call('terminal.list', { threadId })).users.filter(s => !s.record.endedAt);
    assert.equal((await active()).length, 1);
    assert.equal((await active())[0]!.record.cwd, dir);
    await write('pwd\r');
    await wait(() => text.includes(dir), 'Shell 位于线程工作目录');
    await server.client.call('terminal.resize', { ...user, cols: 102, rows: 35 });
    await write('stty size\r');
    await wait(() => text.includes('35 102'), '调整终端大小');
    await write('export MARINA_DEMO=56\r');
    await write('echo $((MARINA_DEMO+20))\r');
    await wait(() => text.includes('76\r\n'), '收到独立 Shell 输出');
    assert.equal((await server.client.call('terminal.snapshot', { threadId })).dataBase64, '');
    assert.equal(fake.sessions.length, 0);
    const guest = { scopes: ['thread:read','thread:write','terminal:operate'] as const, restrictToThread: threadId,
      catchUp() {}, follow() {}, unfollow: () => false };
    await assert.rejects(dispatch(server.app.ctx, guest, 'terminal.snapshot', { terminalId }), { code: 'permission_denied' });
    await assert.rejects(dispatch(server.app.ctx, guest, 'terminal.write', { terminalId, data: 'echo no\r' }), { code: 'permission_denied' });
    await assert.rejects(server.client.call('terminal.snapshot', { threadId: 'other', terminalId }), { code: 'not_found' });
    const before = resets;
    sockets.at(-1)!.close();
    await wait(() => resets > before && text.includes('76\r\n'), '连接恢复后补发原会话');
    server.client.releaseTerminal?.(threadId, 'user');
    const second = (await server.client.call('terminal.createUser', { threadId })).terminal;
    assert.notEqual(second.id, terminalId);
    await server.client.call('terminal.open', { ...user, terminalId: second.id });
    assert.ok(!text.includes('76\r\n'));
    writeFileSync(join(dir, 'local.mjs'), `
      import { createServer } from 'node:http';
      const app = createServer((_, res) => res.end('test'));
      app.listen(0, '127.0.0.1', () => console.log('preview=' + app.address().port));
    `);
    await write('"' + process.execPath + '" local.mjs\r');
    await wait(() => /preview=\d+/.test(text), '临时 HTTP 服务开始监听');
    const port = Number(/preview=(\d+)/.exec(text)![1]);
    const found = await server.client.call('terminal.ports', { terminalId: second.id });
    t.diagnostic(found.unavailable || '发现当前 Shell 的 TCP 端口 ' + port);
    if (found.unavailable) assert.match(found.unavailable, /查不到监听端口/);
    else assert.ok(found.ports.some(p => p.port === port && p.url === 'http://127.0.0.1:' + port));
    assert.equal((await server.client.call('terminal.ports', { terminalId })).ports.some(p => p.port === port), false);
    const fg = await server.client.call('terminal.foreground', { terminalId: second.id });
    assert.ok(fg.foreground.pgid === null || fg.foreground.pgid > 0);
    await write('\x03');
    await wait(() => text.includes('^C') || /preview=\d+\s+[^\n]*[$#]/.test(text), '临时 HTTP 服务停止');
    await write('exit 0\r');
    await wait(() => ended === second.id, '会话退出通知');
    assert.equal((await active()).length, 1);
    await server.close();
    server = await boot();
    await server.client.call('thread.get', { threadId });
    assert.equal((await open()).terminalId, terminalId);
    assert.ok(text.includes('76\r\n'));
    await write('echo $((MARINA_DEMO+21))\r');
    await wait(() => text.includes('77\r\n'), '服务重启后原有环境变量仍在');
    await server.client.call('terminal.close', { terminalId });
    assert.equal((await active()).length, 0);
    await assert.rejects(server.client.call('terminal.write', { terminalId, data: 'x' }), { code: 'conflict' });
    assert.equal((await server.client.call('terminal.snapshot', { terminalId })).dataBase64, '');
    assert.ok(!(await server.client.call('thread.history', { threadId })).events.some(e => e.payload.type === 'user.message'));
    // 多个面板同时恢复或刷新时，首个 Shell 仍在启动。之后再次接回也不能多开。
    const resume = async () => (await server.client.call('terminal.createUser', { threadId, reuse: true })).terminal.id;
    const [resumed, concurrent] = await Promise.all([resume(), resume()]);
    assert.notEqual(resumed, terminalId);
    assert.equal(concurrent, resumed);
    assert.equal(await resume(), resumed);
    assert.deepEqual((await active()).map(item => item.record.id), [resumed]);
    await server.client.call('terminal.close', { terminalId: resumed });
    assert.equal((await active()).length, 0);
  } finally {
    if (shell === undefined) delete process.env.SHELL; else process.env.SHELL = shell;
    await server.close();
    const host = await connectTerminalHost({ paths: terminalHostPaths(dir) }).catch(() => null);
    await host?.shutdown();
    host?.close();
    tmp.cleanup();
  }
});
