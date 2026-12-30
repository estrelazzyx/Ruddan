import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { ForegroundSample } from './protocol.ts';

/**
 * 前台进程组：终端当前归哪个进程组所有（FR-TRM-06）。
 * 它是某一刻的观测值。shell 自己在前台时，这个编号等于 shell 的进程号；
 * 否则就是 shell 交给终端的那个任务（用户敲的命令，或从终端里启动的智能体）。
 */
export interface ForegroundProbe {
  /** 读一批会话领头进程当前的前台进程组。读不到的进程不出现在结果里。 */
  readForegroundPgrps(leaderPids: readonly number[]): Promise<Map<number, number>>;
  /** 某个进程组领头进程的程序名，不带路径和参数。那个进程已经不在时返回 null。 */
  readLeaderName(pgid: number): Promise<string | null>;
}

function runPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ps', args, { timeout: 5000, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        // 一个进程都查不到时 ps 以状态 1 结束。这不是故障，就是没有结果。
        if ((error as { code?: unknown }).code !== 1) {
          reject(error);
          return;
        }
      }
      resolve(stdout ?? '');
    });
  });
}

/** macOS，以及装了 procps 的 Linux：都靠 ps 的 tpgid 列。实测过 macOS；Linux 没有条件验证。 */
class PsForegroundProbe implements ForegroundProbe {
  async readForegroundPgrps(leaderPids: readonly number[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (leaderPids.length === 0) return result;
    const output = await runPs(['-o', 'pid=,tpgid=', '-p', leaderPids.join(',')]);
    for (const line of output.split('\n')) {
      const [pid, tpgid] = line.trim().split(/\s+/);
      if (pid === undefined || tpgid === undefined) continue;
      const group = Number(tpgid);
      // 0 表示这个终端当前没有前台进程组，等于没查到。
      if (group > 0) result.set(Number(pid), group);
    }
    return result;
  }

  async readLeaderName(pgid: number): Promise<string | null> {
    const output = (await runPs(['-o', 'comm=', '-p', String(pgid)])).trim();
    // macOS 的 comm 给的是完整路径，Linux 只给程序名。统一成程序名。
    return output === '' ? null : basename(output);
  }
}

/** 没装 procps 的 Linux：直接读 /proc。没有条件在本机验证，接口与上面那个一致。 */
class ProcForegroundProbe implements ForegroundProbe {
  async readForegroundPgrps(leaderPids: readonly number[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    for (const pid of leaderPids) {
      const group = tpgidOf(pid);
      if (group !== null && group > 0) result.set(pid, group);
    }
    return result;
  }

  async readLeaderName(pgid: number): Promise<string | null> {
    try {
      return readFileSync(`/proc/${pgid}/comm`, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }
}

/** /proc/<pid>/stat 的第 7 个字段是 tpgid。程序名可能带空格和括号，所以从最后一个右括号之后开始数。 */
function tpgidOf(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const value = rest[5];
    return value === undefined ? null : Number(value);
  } catch {
    return null;
  }
}

export function createForegroundProbe(platform = process.platform): ForegroundProbe {
  // ConPTY 没有 POSIX 前台进程组。无法采样时保留未知状态，避免在 Windows 上反复启动 ps。
  if (platform === 'win32') return {
    readForegroundPgrps: async () => new Map(),
    readLeaderName: async () => null,
  };
  return platform === 'linux' && existsSync('/proc/self/stat')
    ? new ProcForegroundProbe()
    : new PsForegroundProbe();
}

export interface ForegroundSamplerOptions {
  probe?: ForegroundProbe;
  /** 两次采样之间的最小间隔。帧很多时不会每一帧都去查。 */
  minIntervalMs?: number;
  now?: () => number;
}

interface Watched {
  leaderPid: number;
}

/**
 * 给输出帧配上前台进程组。每个会话各自留最新的一份样本；
 * 所有会话该查的进程合并成一次 ps，所以会话再多、输出再密，查询频率也有上限。
 */
export class ForegroundSampler {
  private readonly probe: ForegroundProbe;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly watched = new Map<string, Watched>();
  private readonly samples = new Map<string, ForegroundSample>();
  private readonly pending = new Map<string, Watched>();
  private readonly names = new Map<number, string>();
  private scheduled = false;
  private nextAllowedAt = 0;

  constructor(options: ForegroundSamplerOptions = {}) {
    this.probe = options.probe ?? createForegroundProbe();
    this.minIntervalMs = options.minIntervalMs ?? 100;
    this.now = options.now ?? Date.now;
  }

  /** 开始跟踪一个会话，并立刻去采第一份样本。 */
  watch(key: string, leaderPid: number): void {
    this.watched.set(key, { leaderPid });
    this.pending.set(key, { leaderPid });
    this.schedule();
  }

  unwatch(key: string): void {
    this.watched.delete(key);
    this.samples.delete(key);
    this.pending.delete(key);
  }

  /** 这个会话马上要发一帧。返回手头最新的样本，同时按节流窗口决定要不要重新采一次。 */
  request(key: string): ForegroundSample | null {
    const watched = this.watched.get(key);
    if (watched === undefined) return null;
    const sample = this.samples.get(key);
    if (sample === undefined || this.now() - sample.sampledAt >= this.minIntervalMs) {
      this.pending.set(key, watched);
      this.schedule();
    }
    return sample ?? null;
  }

  /** 现在就采一次，等结果回来。 */
  async refresh(key: string): Promise<ForegroundSample | null> {
    const watched = this.watched.get(key);
    if (watched === undefined) return null;
    await this.collect(new Map([[key, watched]]));
    return this.samples.get(key) ?? null;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    const timer = setTimeout(() => {
      this.scheduled = false;
      void this.run();
    }, Math.max(0, this.nextAllowedAt - this.now()));
    timer.unref();
  }

  private async run(): Promise<void> {
    const batch = new Map(this.pending);
    this.pending.clear();
    this.nextAllowedAt = this.now() + this.minIntervalMs;
    try {
      await this.collect(batch);
    } catch {
      // ps 暂时不可用。保留上一次的样本，帧上的采样时间会说明它有多旧。
    }
  }

  /** 查一批会话的前台进程组，并把新出现的进程组的名字查出来。 */
  private async collect(batch: Map<string, Watched>): Promise<void> {
    const pids = [...new Set([...batch.values()].map((item) => item.leaderPid))];
    const pgrps = await this.probe.readForegroundPgrps(pids);
    const fresh = [...new Set(pgrps.values())].filter((pgid) => !this.names.has(pgid));
    if (this.names.size > 512) this.names.clear();
    // 进程组编号就是它领头进程的编号。领头进程已经退出时查不到名字，记成 '?'，以后不再重查。
    for (const pgid of fresh) this.names.set(pgid, (await this.probe.readLeaderName(pgid)) ?? '?');
    for (const key of batch.keys()) this.record(key, pgrps);
  }

  private record(key: string, pgrps: Map<number, number>): ForegroundSample | null {
    const watched = this.watched.get(key);
    const pgid = watched === undefined ? undefined : pgrps.get(watched.leaderPid);
    if (watched === undefined || pgid === undefined) {
      // 进程已经不在了，或者没查到。旧样本不能继续冒充现状。
      this.samples.delete(key);
      return null;
    }
    const sample: ForegroundSample = { pgid, name: this.names.get(pgid) ?? '?', sampledAt: this.now() };
    this.samples.set(key, sample);
    return sample;
  }
}
