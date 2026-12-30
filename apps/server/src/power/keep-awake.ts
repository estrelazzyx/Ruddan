import type { ChildProcess } from 'node:child_process';
import type { KeepAwakeState } from '@marina/contracts';
import { linuxSupply, powerCommand, startPowerProcess, type PowerCommand, type Supply } from './system.ts';

export interface PowerOptions {
  platform?: NodeJS.Platform;
  supply?: () => Promise<Supply>;
  start?: (command: PowerCommand) => ChildProcess;
  pollMs?: number;
  retryMs?: number;
  startupMs?: number;
}

interface Helper {
  child: ChildProcess;
  closed: Promise<void>;
  timeout: NodeJS.Timeout;
}

/** 只管理本服务启动的一个辅助进程。运行状态不持久化，重启后根据设置重新请求。 */
export class KeepAwake {
  private readonly options: PowerOptions;
  private readonly platform: NodeJS.Platform;
  private generation = 0;
  private enabled = false;
  private disposed = false;
  private current: KeepAwakeState = 'off';
  private next: NodeJS.Timeout | null = null;
  private helper: Helper | null = null;
  private releasing: Promise<void> | null = null;

  constructor(options: PowerOptions = {}) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
  }

  get state(): KeepAwakeState { return this.current; }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return;
    this.enabled = enabled;
    this.generation++;
    this.cancelTimer();
    if (!enabled) {
      this.current = 'off';
      this.release();
    } else {
      this.current = 'checking';
      void this.refresh(this.generation);
    }
  }

  async close(): Promise<void> {
    this.setEnabled(false);
    this.disposed = true;
    await this.releasing;
  }

  private cancelTimer(): void {
    if (this.next) clearTimeout(this.next);
    this.next = null;
  }

  private later(delay: number): void {
    this.cancelTimer();
    const id = this.generation;
    this.next = setTimeout(() => { void this.refresh(id); }, delay);
    this.next.unref();
  }

  private async refresh(id: number): Promise<void> {
    if (this.releasing) await this.releasing;
    if (!this.enabled || id !== this.generation) return;
    const command = powerCommand(this.platform);
    if (!command) {
      this.current = 'unsupported';
      return;
    }
    if (this.platform === 'linux') {
      let supply: Supply;
      try { supply = await (this.options.supply ?? linuxSupply)(); } catch { supply = 'unknownPower'; }
      if (id !== this.generation) return;
      this.later(this.options.pollMs ?? 5000);
      if (supply !== 'ac') {
        this.current = supply;
        this.release();
        return;
      }
    }
    if (!this.helper) this.start(command);
  }

  private failed(): void {
    // 同时作废可能仍在读取电源的旧一轮检查，不能让旧结果覆盖退避时间。
    this.generation++;
    this.current = 'unavailable';
    this.release();
    this.later(this.options.retryMs ?? 60_000);
  }

  private start(command: PowerCommand): void {
    let child: ChildProcess;
    this.current = 'checking';
    try { child = (this.options.start ?? startPowerProcess)(command); }
    catch { this.failed(); return; }
    const failed = (): void => {
      if (this.helper?.child === child) this.failed();
    };
    const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
    const timeout = setTimeout(failed, this.options.startupMs ?? 15_000);
    timeout.unref();
    this.helper = { child, closed, timeout };
    child.once('error', failed);
    child.once('exit', failed);
    child.once('close', failed);
    child.stdin?.on('error', failed);
    child.stdout?.on('error', failed);
    const report = (state: KeepAwakeState): void => {
      if (this.helper?.child !== child) return;
      clearTimeout(timeout);
      this.current = state;
    };
    child.once('spawn', () => {
      if (this.helper?.child !== child) return;
      if (this.platform === 'darwin') report('acOnly');
      // 只有 systemd 授予锁并成功启动 cat 后才能收到应答。
      if (this.platform === 'linux') child.stdin?.write('active\n');
    });
    if (this.platform === 'darwin') return;
    let tail = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (this.helper?.child !== child) return;
      const lines = (tail + chunk).split('\n');
      tail = lines.pop() ?? '';
      if (tail.length > 64) return failed();
      for (const line of lines) {
        const value = line.trim();
        if (value === 'active' || (this.platform === 'win32' && (value === 'battery' || value === 'unknownPower'))) {
          report(value);
        } else return failed();
      }
    });
  }

  private release(): void {
    const old = this.helper;
    if (!old) return;
    this.helper = null;
    clearTimeout(old.timeout);
    const { child } = old;
    // 管道关闭让 Linux 下的 cat 先退出，随后 systemd-inhibit 自动释放。其余平台直接结束请求。
    child.stdin?.end();
    const alive = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    if (this.platform !== 'linux' && alive()) child.kill('SIGTERM');
    const fallback = setTimeout(() => { if (alive()) child.kill('SIGKILL'); }, 1500);
    fallback.unref();
    this.releasing = old.closed.then(() => {
      clearTimeout(fallback);
      this.releasing = null;
    });
  }
}
