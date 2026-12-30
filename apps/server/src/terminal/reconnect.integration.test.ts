import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import type { TerminalHostClient, TerminalHostPaths } from '@marina/terminal-host';
import { createApp, type App } from '../app.ts';
import { Db } from '../db.ts';
import { TerminalService } from './service.ts';

/**
 * 端到端：一个真实的“主进程”（testing/main-process.ts，走 createApp 装配）、真实的终端宿主进程、真实的伪终端。
 * 要证明的是 A7 的完成标准那一句（FR-TRM-07）：主进程崩溃不打断正在运行的终端，重启之后接回的是同一个进程。
 *
 * 崩溃是用 SIGKILL 模拟的：主进程来不及收尾，和真的崩溃一样。
 * 被驱动的是 testing/fake-agent.mjs，用当前这个 Node 的绝对路径启动（本机没有系统级 Node，也没有任何智能体）。
 */

const mainProcess = fileURLToPath(new URL('./testing/main-process.ts', import.meta.url));
const CLIENT = { name: 'marina-test', version: '0.0.0' };
const cleanup: (() => unknown)[] = [];

after(async () => {
  for (const dispose of cleanup.reverse()) await dispose();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 等到条件成立。探针可以是同步的，也可以返回 Promise；返回 null、undefined、false 都表示还没好。 */
type NotYet = null | undefined | false;
async function waitFor<T>(probe: () => T | NotYet | Promise<T | NotYet>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    await sleep(25);
  }
  throw new Error(`等不到：${what}`);
}

const decode = (dataBase64: string): string => Buffer.from(dataBase64, 'base64').toString('utf8');
const outputOf = (app: App, threadId: string): string => decode(app.orchestrator.output.snapshot(threadId).dataBase64);
const shell = (): { command: string[]; env: Record<string, string> } => ({
  command: ['/bin/sh'],
  env: { PATH: '/usr/bin:/bin', TERM: 'xterm-256color' },
});

/** 一个临时数据目录。收尾时把宿主关掉再删目录。 */
async function makeEnv(prefix: string): Promise<{ dataDir: string; paths: TerminalHostPaths; dbPath: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), prefix));
  const env = { dataDir, paths: terminalHostPaths(dataDir), dbPath: join(dataDir, 'marina.db') };
  cleanup.push(async () => {
    await connectTerminalHost({ paths: env.paths, client: CLIENT })
      .then((client) => client.shutdown())
      .catch(() => {});
    await sleep(150);
    rmSync(dataDir, { recursive: true, force: true });
  });
  return env;
}

/** 起一个“主进程”，等它在标准输出上报告就绪。之后由调用方把它杀掉。 */
async function startMainProcess(
  dataDir: string,
  mode: 'agent' | 'user',
): Promise<{ child: ChildProcess; report: Record<string, unknown> }> {
  const child = spawn(process.execPath, [mainProcess, dataDir, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding('utf8');
  const report = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error(`主进程（${mode}）没有在 30 秒内报告就绪。${stderr}`)), 30_000);
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffered.slice(0, newline)) as Record<string, unknown>);
      } catch {
        reject(new Error(`主进程报告的不是一行 JSON：${buffered.slice(0, 200)}`));
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`主进程没报告就绪就退出了（${code ?? signal}）。${stderr}`));
    });
  });
  return { child, report };
}

/** 主进程崩溃：SIGKILL，不给它任何收尾的机会。 */
async function crash(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGKILL');
  await exited;
}

const text = (report: Record<string, unknown>, key: string): string => {
  const value = report[key];
  if (typeof value !== 'string') throw new Error(`主进程的报告里没有 ${key}：${JSON.stringify(report)}`);
  return value;
};
const number = (report: Record<string, unknown>, key: string): number => {
  const value = report[key];
  if (typeof value !== 'number') throw new Error(`主进程的报告里没有 ${key}：${JSON.stringify(report)}`);
  return value;
};

describe('主进程崩溃之后接回原来的终端（FR-TRM-07）', () => {
  it('智能体终端：主进程被杀之后它还在宿主里跑，重启后的内核接回同一个进程，画面也补回来', { timeout: 60_000 }, async () => {
    const env = await makeEnv('marina-th-crash-');

    // ---- 上一个主进程：建线程、对话，然后崩溃 ----
    const first = await startMainProcess(env.dataDir, 'agent');
    const threadId = text(first.report, 'threadId');
    const pid = number(first.report, 'pid');
    const sessionId = `agent:${threadId}`;
    await crash(first.child);

    // ---- 主进程已经没了，终端还在 ----
    const client = await connectTerminalHost({ paths: env.paths, client: CLIENT });
    cleanup.push(() => client.shutdown());
    assert.deepEqual(
      (await client.list()).map((session) => [session.id, session.pid, session.alive]),
      [[sessionId, pid, true]],
      '宿主里的会话原样还在',
    );
    assert.doesNotThrow(() => process.kill(pid, 0), '那个进程真的还活着');

    let offline = '';
    const witness = await client.attach(sessionId, 0, {
      onFrame: frame => { offline += Buffer.from(frame.data).toString(); },
    });
    await client.write(sessionId, 'during downtime\r');
    await waitFor(() => offline.includes('echo:during downtime'), '主服务离线期间宿主已收到输出');
    witness.stop();
    const app = createApp({ dataDir: env.dataDir, knownBinaries: [] });
    cleanup.push(() => app.close());
    await app.listen(0);
    const service = await app.ctx.terminals.get();
    assert.equal(app.runner.has(threadId), true, '无需再发消息就已恢复');
    assert.equal(service.listForThread(threadId).agent?.record.pid, pid);
    assert.equal(outputOf(app, threadId).split('echo:hello before crash').length, 2);
    assert.ok(outputOf(app, threadId).includes('echo:during downtime'));

    await app.orchestrator.execute({ commandId: 'after-1', type: 'thread.send', threadId, text: 'pid' });
    const pids = await waitFor(
      () => {
        const all = [...outputOf(app, threadId).matchAll(/pid (\d+)\s/g)].map((match) => match[1]);
        return all.length >= 2 ? all : null;
      },
      '崩溃前后各报一次进程号',
    );
    assert.deepEqual(pids, [String(pid), String(pid)], '两次都是原来那个进程');
    assert.ok(outputOf(app, threadId).includes('echo:hello before crash'), '崩溃前画过的内容从宿主留着的缓冲里补回来了');
    assert.equal(app.orchestrator.getThread(threadId)?.state, 'running');
    assert.equal(app.runner.has(threadId), true);

    await app.orchestrator.execute({ commandId: 'after-2', type: 'thread.send', threadId, text: 'hello after restart' });
    await waitFor(() => outputOf(app, threadId).includes('echo:hello after restart'), '接上之后还能对话');
    assert.equal(
      (await client.list()).filter((session) => session.kind === 'agent').length,
      1,
      '从头到尾只有这一个会话',
    );

    // 正常结束：退出结果内核和终端模块都记下。
    await app.orchestrator.execute({ commandId: 'bye', type: 'thread.send', threadId, text: 'exit 4' });
    await waitFor(() => app.orchestrator.getThread(threadId)?.stateReason === 'exited:4', '进程以退出码 4 结束');
    const ended = await waitFor(() => (service.get(sessionId)?.endReason === 'exited' ? service.get(sessionId) : null), '终端模块记下退出');
    assert.equal(ended.exitCode, 4);
    assert.equal(app.runner.has(threadId), false);
  });

  it('正常关服保留进程，归档结束进程，再次启动不复活', { timeout: 60_000 }, async () => {
    const { dataDir, paths } = await makeEnv('marina-th-restart-');
    const options = { dataDir, knownBinaries: [] };
    const first = createApp(options);
    await first.listen(0);
    const created = await first.orchestrator.execute({
      commandId: 'create', type: 'thread.create', driverId: 'pty', command: ['/bin/sh'], cwd: dataDir,
    });
    if (!created.ok || !created.threadId) throw new Error(JSON.stringify(created));
    const threadId = created.threadId;
    const client = await (async () => {
      try {
        await first.orchestrator.execute({ commandId: 'send', type: 'thread.send', threadId, text: 'echo marker-$$' });
        await waitFor(() => /marker-\d+/.test(outputOf(first, threadId)), '首次输出');
        return await connectTerminalHost({ paths });
      } finally { await first.close(); }
    })();
    cleanup.push(() => client.shutdown());
    const original = (await client.list())[0]!;
    assert.equal(original.alive, true);
    const second = createApp(options);
    try {
      await second.listen(0);
      assert.ok(outputOf(second, threadId).includes('marker-' + original.pid));
      assert.equal(second.runner.has(threadId), true);
      await second.orchestrator.execute({ type: 'thread.archive', commandId: 'archive', threadId });
      await waitFor(() => !second.runner.has(threadId), '归档终止会话');
      assert.equal((await client.list()).some(s => s.alive), false);
    } finally { await second.close(); }
    const third = createApp(options);
    try {
      await third.listen(0);
      assert.equal(third.runner.has(threadId), false);
      assert.equal((await client.list()).some(s => s.alive), false);
    } finally { await third.close(); }
  });

  it('用户终端：主进程被杀之后它还在，重启后滚屏补回来，前台判断走的是真实采样', { timeout: 60_000 }, async () => {
    const env = await makeEnv('marina-th-user-crash-');

    const first = await startMainProcess(env.dataDir, 'user');
    const terminalId = text(first.report, 'terminalId');
    const pid = number(first.report, 'pid');
    await crash(first.child);

    const client = await connectTerminalHost({ paths: env.paths, client: CLIENT });
    cleanup.push(() => client.shutdown());
    const db = new Db(env.dbPath);
    const service = new TerminalService({ db, host: client, shellCommand: shell });
    cleanup.push(() => {
      service.close();
      db.close();
    });
    const report = await service.sync();
    assert.deepEqual(report.live.map((record) => [record.id, record.pid]), [[terminalId, pid]]);
    assert.ok(decode(service.snapshot(terminalId).dataBase64).includes('marker-42'), '滚屏从宿主留着的输出里补回来了');

    await service.write(terminalId, 'echo after-restart\r');
    await waitFor(() => decode(service.snapshot(terminalId).dataBase64).includes('after-restart'), '重启之后还能用');

    // 命令跑完 shell 回到前台：宿主真的去 ps 里查了一次。
    const foreground = await waitFor(async () => {
      const state = await service.foreground(terminalId);
      return state.kind === 'shell' ? state : null;
    }, 'shell 回到前台');
    assert.equal(foreground.pgid, pid);
    assert.equal(foreground.name, 'sh');

    const closed = await service.closeTerminal(terminalId);
    assert.equal(closed.endReason, 'exited');
    assert.equal(decode(service.snapshot(terminalId).dataBase64), '', '终端关了，滚屏随之清空');
  });
});
