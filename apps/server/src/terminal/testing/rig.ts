import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Db } from '../../db.ts';
import { TerminalService, type TerminalServiceOptions } from '../service.ts';
import { FakeHost } from './fake-host.ts';

/**
 * 只给测试用的装配：一个临时数据目录、真实的 SQLite、一个假的终端宿主。每个测试用自己的 t.after 收尾。
 */

export interface Rig {
  dataDir: string;
  host: FakeHost;
  clock: { now: number };
  /** 打开这个数据目录上的数据库。同一个测试里可以打开多次（模拟主进程重启前后各一套）。 */
  openDb(): Db;
  /** 在这个数据目录上装配一套终端模块。再调一次就得到“重启之后”的那一套。 */
  boot(overrides?: Partial<TerminalServiceOptions>): TerminalService;
}

export function rigTerminal(t: TestContext, options: { prefix?: string; agentPrograms?: string[] } = {}): Rig {
  const dataDir = mkdtempSync(join(tmpdir(), options.prefix ?? 'marina-terminal-'));
  const databases: Db[] = [];
  t.after(() => {
    for (const db of databases) {
      try {
        db.close();
      } catch {
        // 已经关过了。
      }
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
  const clock = { now: 10_000 };
  const host = new FakeHost(() => clock.now);
  const openDb = (): Db => {
    const db = new Db(join(dataDir, 'marina.db'));
    databases.push(db);
    return db;
  };
  return {
    dataDir,
    host,
    clock,
    openDb,
    boot: (overrides) =>
      new TerminalService({
        db: openDb(),
        host,
        now: () => clock.now,
        agentPrograms: () => options.agentPrograms ?? [],
        // 测试里用 /bin/sh 当用户终端，不去动这台机器的登录 shell。
        shellCommand: () => ({ command: ['/bin/sh'], env: { PATH: '/usr/bin:/bin' } }),
        ...overrides,
      }),
  };
}

/** 在临时目录里放一个真实存在的可执行文件。 */
export function executableStub(t: TestContext, name = 'fake-agent'): string {
  const dir = mkdtempSync(join(tmpdir(), 'marina-terminal-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  return file;
}

export const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(probe: () => T | null | undefined | false, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value !== null && value !== undefined && value !== false) return value;
    await tick(10);
  }
  throw new Error(`等不到：${what}`);
}

export function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}
