import type { Db } from '../db.ts';
import { writeIn } from './db-util.ts';
import type { RunInstallResult } from './worktrees.ts';

export const interruptedMessage = '主机在安装时停止。请先检查工作树，新消息会重新尝试安装。';

function stillAlive(pid: number | null): boolean {
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    // 信号 0 只检查进程是否存在。绝不向从数据库读到的进程发送终止信号。
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** 只终止本服务持有进程句柄的任务。接手旧数据库只核对，不重放。 */
export class InstallLifecycle {
  private readonly db: Db;
  private readonly jobs = new Map<AbortController, Promise<RunInstallResult>>();
  private timer: NodeJS.Timeout | null = null;
  private closing = false;

  constructor(db: Db) { this.db = db; }

  run(start: (signal: AbortSignal) => Promise<RunInstallResult>): Promise<RunInstallResult> {
    if (this.closing) return Promise.resolve({ ok: false, code: 'interrupted', message: interruptedMessage });
    const controller = new AbortController();
    const job = start(controller.signal).finally(() => { this.jobs.delete(controller); });
    this.jobs.set(controller, job);
    return job;
  }

  recover(): void {
    if (this.closing) return;
    const pending = this.db.raw.prepare(
      "SELECT id, install_host_pid, install_child_pid FROM worktrees WHERE install_status = 'running' AND removed_at IS NULL"
    ).all() as { id: string; install_host_pid: number | null; install_child_pid: number | null }[];
    let waiting = false;
    for (const row of pending) {
      if (stillAlive(row.install_host_pid) || stillAlive(row.install_child_pid)) {
        waiting = true;
        continue;
      }
      writeIn(this.db, () => this.db.raw.prepare(
        "UPDATE worktrees SET install_status = 'interrupted', install_log = ?, ready = 0, install_host_pid = NULL, install_child_pid = NULL " +
        "WHERE id = ? AND install_status = 'running' AND install_host_pid IS ? AND install_child_pid IS ? AND removed_at IS NULL"
      ).run(interruptedMessage, row.id, row.install_host_pid, row.install_child_pid));
    }
    if (waiting && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.recover();
      }, 5000);
      this.timer.unref();
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const controller of this.jobs.keys()) controller.abort();
    await Promise.allSettled(this.jobs.values());
  }
}

/** 关闭期间不用等待外部 PATH 查询。晚到的结果会被忽略。 */
export function resolveBeforeClose(lookup: Promise<string | null>, signal?: AbortSignal): Promise<string | null> {
  if (!signal) return lookup;
  return new Promise((resolve, reject) => {
    const stop = () => resolve(null);
    signal.addEventListener('abort', stop, { once: true });
    void lookup.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    if (signal.aborted) stop();
  });
}
