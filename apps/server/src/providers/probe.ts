import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import type { Db } from '../db.ts';
import { BASE_ENV_NAMES, buildChildEnv } from './policy.ts';
import type { ProviderInstance } from './types.ts';

/**
 * 版本与参数支持探测（FR-PRV-14）：问已安装的命令行它的版本，再看它的帮助文本里有哪些参数。
 * 探测是被动的：不分配终端、标准输入直接是 EOF、只给最小的一组环境变量（没有任何凭据）、超时就杀掉，
 * 所以不会启动会话，也触发不了登录。结果缓存在提供方实例上，程序文件变了才重新探测。
 */

export interface ProbeResult {
  binary: string;
  /** `--version` 输出的第一行。 */
  versionRaw: string | null;
  /** 从版本输出里解析出的 x.y.z；解析不出来时为 null。 */
  version: string | null;
  /** 候选参数里，帮助文本确实提到的那几个。取不到帮助文本时全为 false。 */
  supports: Record<string, boolean>;
  probedAt: number;
}

/** 驱动给的规则：哪个参数从哪个版本起才有。 */
export interface ArgRule {
  flag: string;
  /** 从这个版本起才有的参数；不看版本时省略。 */
  minVersion?: string | null;
}

/** 真正去问程序的两步。测试里换成假的。 */
export interface ProbeRunner {
  version(binary: string): Promise<string | null>;
  help(binary: string): Promise<string | null>;
}

const VERSION_PATTERN = /(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/;

/** 从一段输出里解析版本号，例如 `1.2.3`、`2.1.0-beta.1`。必须带小数点，免得把年份当成版本。 */
export function parseVersion(raw: string | null): string | null {
  if (raw === null) return null;
  const match = VERSION_PATTERN.exec(raw);
  if (match === null) return null;
  const core = `${match[1] ?? 0}.${match[2] ?? 0}.${match[3] ?? 0}`;
  const pre = match[4];
  return pre === undefined ? core : `${core}-${pre}`;
}

interface VersionParts {
  numbers: number[];
  pre: string | null;
}

function partsOf(version: string): VersionParts {
  const [core = '', pre] = version.split('-', 2);
  const numbers = core.split('.').map((part) => Number(part));
  return { numbers, pre: pre === undefined ? null : pre };
}

/** 比较两个 parseVersion 得到的版本号。带预发布后缀的版本排在同号正式版之前。 */
export function compareVersions(a: string, b: string): number {
  const left = partsOf(a);
  const right = partsOf(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.numbers[index] ?? 0) - (right.numbers[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  return left.pre < right.pre ? -1 : 1;
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 帮助文本里提到了这个参数。参数名后面不能再接字母、数字、下划线或连字符，所以 `--resume` 不算提到 `--resume-session`。 */
export function mentionsArg(helpText: string, flag: string): boolean {
  return new RegExp(`${escapeRegExp(flag)}(?![A-Za-z0-9_-])`).test(helpText);
}

/**
 * 按探测结果挑出可以用的参数：帮助文本里确实有、版本也够的才加。
 * 没探测过，或者探测不到的，一个都不加：不往命令行里放没有核实的参数。
 */
export function selectArgs(probe: ProbeResult | null, rules: readonly ArgRule[]): string[] {
  if (probe === null) return [];
  const picked: string[] = [];
  for (const rule of rules) {
    if (probe.supports[rule.flag] !== true) continue;
    if (rule.minVersion !== null && rule.minVersion !== undefined) {
      const minimum = parseVersion(rule.minVersion);
      if (probe.version === null || minimum === null || compareVersions(probe.version, minimum) < 0) continue;
    }
    picked.push(rule.flag);
  }
  return picked;
}

// 只追加，不改已经发布过的条目。
const CACHE_SCHEMA: readonly string[] = [
  `CREATE TABLE provider_probe_cache (
    instance_id TEXT PRIMARY KEY,
    binary TEXT NOT NULL,
    binary_mtime INTEGER NOT NULL,
    binary_size INTEGER NOT NULL,
    candidate_args TEXT NOT NULL,
    version_raw TEXT,
    version TEXT,
    supports TEXT NOT NULL,
    probed_at INTEGER NOT NULL
  )`,
];

interface CacheRow {
  instance_id: string;
  binary: string;
  binary_mtime: number;
  binary_size: number;
  candidate_args: string;
  version_raw: string | null;
  version: string | null;
  supports: string;
  probed_at: number;
}

function toResult(row: CacheRow): ProbeResult {
  return {
    binary: row.binary,
    versionRaw: row.version_raw,
    version: row.version,
    supports: JSON.parse(row.supports) as Record<string, boolean>,
    probedAt: row.probed_at,
  };
}

interface Captured {
  stdout: string;
  stderr: string;
}

/** 运行一次并收集输出。超时或输出过多被杀掉时返回空串；退出码不为零也照收，不少程序把用法打到 stderr。 */
function runCaptured(binary: string, args: string[], env: Record<string, string>, timeoutMs: number, cwd?: string): Promise<Captured> {
  return new Promise((resolve) => {
    const child = execFile(
      binary,
      args,
      { timeout: timeoutMs, maxBuffer: 256 * 1024, killSignal: 'SIGKILL', env, cwd, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error !== null && error.killed) {
          resolve({ stdout: '', stderr: '' });
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    // 标准输入立刻给 EOF：交互式程序等不到输入，也就起不了会话。
    child.stdin?.end();
  });
}

/** 真的去问程序的探测器。探测用的环境变量按白名单来，所以程序看不到服务进程里的任何凭据。 */
export function createCliProbeRunner(
  options: { env?: Readonly<Record<string, string | undefined>>; timeoutMs?: number; isolated?: boolean; cwd?: string } = {},
): ProbeRunner {
  const env = options.isolated
    ? buildChildEnv(options.env ?? {}, {}, [...BASE_ENV_NAMES.filter(n => !n.startsWith('SSH_')),
      'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])
    : buildChildEnv(options.env ?? process.env, {});
  const timeoutMs = options.timeoutMs ?? 3000;
  return {
    async version(binary) {
      const { stdout, stderr } = await runCaptured(binary, ['--version'], env, timeoutMs, options.cwd);
      const line = [stdout, stderr]
        .join('\n')
        .split('\n')
        .map((candidate) => candidate.trim())
        .find((candidate) => candidate !== '');
      return line === undefined ? null : line.slice(0, 200);
    },
    async help(binary) {
      const { stdout, stderr } = await runCaptured(binary, ['--help'], env, timeoutMs, options.cwd);
      const text = `${stdout}\n${stderr}`.trim();
      return text === '' ? null : text.slice(0, 64 * 1024);
    },
  };
}

/**
 * 探测结果缓存，按实例存（FR-PRV-14）。同一个驱动的两个实例各有各的缓存，互不串用。
 * 程序文件变了（修改时间或大小不同）、换了个程序、候选参数变了、或者放了太久，都会重新探测。
 */
export class ProbeCache {
  private readonly db: Db;
  private readonly runner: ProbeRunner;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(deps: { db: Db; runner: ProbeRunner; now?: () => number; ttlMs?: number }) {
    this.db = deps.db;
    this.runner = deps.runner;
    this.now = deps.now ?? Date.now;
    this.ttlMs = deps.ttlMs ?? 24 * 60 * 60 * 1000;
    this.db.ensureSchema('providers.probe', CACHE_SCHEMA);
  }

  async get(instance: ProviderInstance, binary: string, candidateArgs: readonly string[]): Promise<ProbeResult> {
    let stat;
    try {
      stat = statSync(binary);
    } catch {
      throw new Error(`找不到程序“${binary}”，没法探测它的版本`);
    }
    const mtime = Math.floor(stat.mtimeMs);
    const size = stat.size;
    const argsKey = JSON.stringify(candidateArgs);

    const row = this.db.raw
      .prepare('SELECT * FROM provider_probe_cache WHERE instance_id = ?')
      .get(instance.id) as CacheRow | undefined;
    const now = this.now();
    if (
      row !== undefined &&
      row.binary === binary &&
      row.binary_mtime === mtime &&
      row.binary_size === size &&
      row.candidate_args === argsKey &&
      now - row.probed_at < this.ttlMs
    ) {
      return toResult(row);
    }

    const versionRaw = await this.runner.version(binary);
    const help = candidateArgs.length === 0 ? null : await this.runner.help(binary);
    const supports: Record<string, boolean> = {};
    for (const flag of candidateArgs) supports[flag] = help !== null && mentionsArg(help, flag);
    const result: ProbeResult = { binary, versionRaw, version: parseVersion(versionRaw), supports, probedAt: this.now() };
    this.db.raw
      .prepare(
        'INSERT INTO provider_probe_cache (instance_id, binary, binary_mtime, binary_size, candidate_args, version_raw, version, supports, probed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(instance_id) DO UPDATE SET binary = excluded.binary, binary_mtime = excluded.binary_mtime, binary_size = excluded.binary_size, candidate_args = excluded.candidate_args, version_raw = excluded.version_raw, version = excluded.version, supports = excluded.supports, probed_at = excluded.probed_at',
      )
      .run(
        instance.id,
        binary,
        mtime,
        size,
        argsKey,
        result.versionRaw,
        result.version,
        JSON.stringify(result.supports),
        result.probedAt,
      );
    return result;
  }

  /** 换了程序、或者用户要求重新自检时清掉一个实例的缓存。 */
  invalidate(instanceId: string): void {
    this.db.raw.prepare('DELETE FROM provider_probe_cache WHERE instance_id = ?').run(instanceId);
  }
}
