/**
 * 测试用的“主进程”。和真实服务端走同一个装配函数（createApp），智能体走默认驱动。
 *
 * 起好之后在标准输出上打一行 JSON，然后一直活着，等测试用 SIGKILL 把它杀掉。
 * 被杀的时候它什么都来不及做，这正是要模拟的主进程崩溃。
 *
 *   node main-process.ts <数据目录> agent   建一个线程，让假智能体报出自己的进程号
 *   node main-process.ts <数据目录> user    开一个用户终端，跑一条命令
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { createApp } from '../../app.ts';
import { Db } from '../../db.ts';
import { TerminalService } from '../service.ts';

const dataDir = process.argv[2];
const mode = process.argv[3];
if (dataDir === undefined || (mode !== 'agent' && mode !== 'user')) {
  process.stderr.write('用法：node main-process.ts <数据目录> agent|user\n');
  process.exit(2);
}

const fakeAgent = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const decode = (dataBase64: string): string => Buffer.from(dataBase64, 'base64').toString('utf8');

async function waitFor<T>(probe: () => T | null | undefined | false, what: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== null && value !== undefined && value !== false) return value;
    await sleep(20);
  }
  throw new Error(`等不到：${what}`);
}

const shellCommand = (): { command: string[]; env: Record<string, string> } => ({
  command: ['/bin/sh'],
  env: { PATH: '/usr/bin:/bin', TERM: 'xterm-256color' },
});

try {
  const report = (value: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };

  if (mode === 'agent') {
    const app = createApp({ dataDir, knownBinaries: [] });
    await app.listen(0);
    const created = await app.orchestrator.execute({
      commandId: 'create',
      type: 'thread.create',
      driverId: 'pty',
      command: [process.execPath, fakeAgent],
      cwd: dataDir,
    });
    if (!created.ok || created.threadId === undefined) throw new Error(`建线程失败：${JSON.stringify(created)}`);
    const threadId = created.threadId;
    const output = (): string => decode(app.orchestrator.output.snapshot(threadId).dataBase64);
    await app.orchestrator.execute({ commandId: 'send-1', type: 'thread.send', threadId, text: 'hello before crash' });
    await app.orchestrator.execute({ commandId: 'send-2', type: 'thread.send', threadId, text: 'pid' });
    const pid = await waitFor(() => /pid (\d+)\s/.exec(output())?.[1], '智能体报出自己的进程号');
    report({ threadId, pid: Number(pid) });
  } else {
    const paths = terminalHostPaths(dataDir);
    const host = await ensureTerminalHost({ paths, client: { name: 'marina-test-main', version: '0.0.0' } });
    const db = new Db(join(dataDir, 'marina.db'));
    const service = new TerminalService({ db, host, shellCommand });
    await service.sync();
    const terminal = await service.open({ threadId: 'thread-user', cwd: dataDir, cols: 100, rows: 30 });
    await service.write(terminal.id, 'echo marker-$((6*7))\r');
    await waitFor(() => decode(service.snapshot(terminal.id).dataBase64).includes('marker-42'), '命令的输出进了滚屏');
    report({ terminalId: terminal.id, pid: terminal.pid });
  }
} catch (error) {
  process.stderr.write(`主进程起不来：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
}
