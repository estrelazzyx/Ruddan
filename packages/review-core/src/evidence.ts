/**
 * 验证证据：回合结束后执行项目声明的验证命令，结果进入变更包；工作区变了，证据就过期（FR-REV-05、06、08、13）。
 *
 * 两条底线：
 * - 只执行 `marina.json` 里声明、且被人逐字批准过的命令（FR-WS-08）。每次执行前都重新核对一次。
 * - 命令是参数数组，不经过 shell；环境变量只放行必要的几个；有超时和输出上限。
 *
 * 线上形状用契约里的 `Evidence`、`EvidenceCheck`；多出的 `binding` 由服务端保存，用来判断过期。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Evidence, EvidenceCheck, EvidenceStatus } from '@marina/contracts';
import { formatCommand } from './command-display.ts';

export { formatCommand };

export const DEFAULT_VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
/** 保留在证据里的输出上限（取末尾）。 */
export const DEFAULT_VERIFY_OUTPUT_BYTES = 16 * 1024;
/** 摘要里最多放几行输出。 */
const SUMMARY_LINES = 20;
const SUMMARY_CHARS = 2000;

/** 证据绑定的工作树状态（FR-REV-13）。 */
export interface EvidenceBinding {
  /** 产生证据时工作树所处的检查点。 */
  checkpointId: string | null;
  /** 产生证据时工作树状态的指纹。 */
  fingerprint: string;
}

export interface BoundEvidence extends Evidence {
  binding: EvidenceBinding;
}

/** 用来算指纹的工作树状态。三样里任何一样变了，都算工作区变了。 */
export interface WorktreeState {
  /** 分支头指向的提交；还没有提交时为 null。 */
  head: string | null;
  /** 未提交改动的 diff 文本（已暂存和未暂存都算）。 */
  diff: string;
  /** 未跟踪的文件及其内容。用 `describeUntracked` 生成。 */
  untracked: string;
}

export interface VerifyInput {
  signal?: AbortSignal;
  /** 在哪个目录里执行（线程的工作树）。 */
  cwd: string;
  /** `marina.json` 里声明的验证命令（参数数组）。没声明就是 null。 */
  verify: readonly string[] | null;
  /** 这条命令现在是否被人逐字批准。执行前会调用一次；返回 false 就不执行。 */
  isApproved: (command: readonly string[]) => boolean | Promise<boolean>;
  binding: EvidenceBinding;
  /** 用户跳过了这一轮验证。 */
  skipped?: boolean;
  now?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** 交给子进程的环境变量。默认只放行必要的几个。 */
  env?: NodeJS.ProcessEnv;
  /** 输出写进证据之前先过一遍（抹掉令牌）。 */
  redact?: (text: string) => string;
}

export interface MergeAdvice {
  /** 默认是否建议合并。只是建议；要不要强制由 `canMerge` 按策略决定。 */
  recommended: boolean;
  reasons: string[];
}

export interface MergeDecision {
  allowed: boolean;
  reasons: string[];
}

/** 证据策略（FR-REV-08，P1）。默认都是 false：只给建议，不强制。 */
export interface EvidencePolicy {
  /** 没有证据（项目没声明，或者被跳过）时仍然建议合并。 */
  allowWithoutEvidence?: boolean;
  /** 要求声明的验证全部跑过才算数。 */
  requireComplete?: boolean;
  /** 由服务端强制：证据不全、失败或已过期时不得合并。 */
  enforce?: boolean;
}

/** 交给验证命令的环境变量里放行哪些。其余（包括 Ruddan 自己的变量和各种令牌）不交给子进程。 */
const ENV_PASSTHROUGH: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'CI', 'NO_COLOR',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'SystemRoot', 'windir', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'USERPROFILE',
];

export function minimalEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENV_PASSTHROUGH) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 工作树状态的指纹。同样的状态总是得到同样的指纹。 */
export function stateFingerprint(state: WorktreeState): string {
  return sha256(`${state.head ?? ''}\0${state.diff}\0${state.untracked}`);
}

/**
 * 未跟踪的文件清单及各自内容的哈希。新文件的 diff 里看不到，但不弄进来，
 * “验证之后智能体又新建了一个文件”就发现不了。
 */
export function describeUntracked(root: string, names: readonly string[], maxFileBytes = 16 * 1024 * 1024): string {
  const entries: string[] = [];
  for (const name of [...new Set(names)].sort()) {
    if (!name) continue;
    const target = resolve(root, name);
    const rel = relative(resolve(root), target);
    // 来自 git 的文件名也可能指向工作树之外（符号链接）；那种情况如实记下，不去读。
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      entries.push(`${name}\toutside-worktree`);
      continue;
    }
    try {
      const stat = statSync(target);
      if (stat.isDirectory()) {
        entries.push(`${name}\tdirectory`);
        continue;
      }
      const content = readFileSync(target);
      const body = content.length > maxFileBytes ? content.subarray(0, maxFileBytes) : content;
      entries.push(`${name}\t${stat.size}\t${sha256(body)}`);
    } catch {
      entries.push(`${name}\tunreadable`);
    }
  }
  return entries.join('\n');
}

export function missingEvidence(binding: EvidenceBinding, now = Date.now()): BoundEvidence {
  return { status: 'missing', checks: [], boundCheckpointId: binding.checkpointId, generatedAt: now, expiredAt: null, binding };
}

function skippedCheck(command: readonly string[], reason: string): EvidenceCheck {
  return { name: 'verify', command: formatCommand(command), status: 'skipped', durationMs: 0, summary: reason };
}

/** 去掉终端颜色和光标控制序列。 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[[()#;?][0-9;?]*[ -/]*[@-~]/g, '');
}

/** 只保留末尾一段输出。测试框架动辄输出几 MB，证据里只放得下最后这些。 */
class Tail {
  private readonly limit: number;
  private chunks: Buffer[] = [];
  private size = 0;
  /** 一共收到多少字节。 */
  total = 0;

  /** 现在留着多少字节。 */
  get kept(): number {
    return this.size;
  }

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit && this.chunks.length > 1) {
      const dropped = this.chunks.shift() as Buffer;
      this.size -= dropped.length;
    }
  }

  text(): string {
    return this.chunks.map((chunk) => chunk.toString('utf8')).join('');
  }
}

function tailOfOutput(raw: string, tail: Tail, redact: (text: string) => string): string {
  const lines = stripAnsi(raw)
    .replace(/\s+$/, '')
    .split(/\r\n|\r|\n/)
    .map((line) => redact(line.trimEnd()))
    .filter((line, index, all) => line.trim() !== '' || (index > 0 && all[index - 1]?.trim() !== ''));
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (kept.length >= SUMMARY_LINES || used + line.length + 1 > SUMMARY_CHARS) break;
    kept.unshift(line);
    used += line.length + 1;
  }
  const omitted = lines.length - kept.length;
  const cut = tail.total - tail.kept;
  // 按字节截断发生在按行计数之前，所以两个数都要如实写出来。
  const prefix =
    cut > 0
      ? `……（输出一共 ${tail.total} 字节，只保留了末尾 ${tail.kept} 字节；其中再省略 ${omitted} 行）\n`
      : omitted > 0
        ? `……（前面省略 ${omitted} 行）\n`
        : '';
  return kept.length === 0 ? '' : `${prefix}${kept.join('\n')}`;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

interface RunResult {
  check: EvidenceCheck;
  status: 'passed' | 'failed';
}

function runCheck(argv: readonly string[], input: VerifyInput): Promise<RunResult> {
  const command = formatCommand(argv);
  const redact = input.redact ?? ((text: string) => text);
  const timeoutMs = input.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const tail = new Tail(input.maxOutputBytes ?? DEFAULT_VERIFY_OUTPUT_BYTES);
  return new Promise((resolveRun) => {
    const started = Date.now();
    let settled = false;
    const finish = (status: 'passed' | 'failed', exitCode: number | null, note: string): void => {
      if (settled) return;
      settled = true;
      input.signal?.removeEventListener('abort', terminate);
      const durationMs = Date.now() - started;
      const output = tailOfOutput(tail.text(), tail, redact);
      resolveRun({
        status,
        check: {
          name: 'verify',
          command,
          status,
          durationMs,
          summary: [`${status === 'passed' ? '通过' : '失败'}（${note}，耗时 ${seconds(durationMs)}）`, output].filter(Boolean).join('\n'),
        },
      });
    };
    const child = spawn(argv[0] ?? '', argv.slice(1), {
      cwd: input.cwd,
      env: input.env ?? minimalEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    child.stdout?.on('data', (chunk: Buffer) => tail.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => tail.push(chunk));
    const terminate = () => {
      if (!child.pid || settled) return;
      if (process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* 回退到子进程 */ }
      }
      child.kill('SIGKILL');
    };
    input.signal?.addEventListener('abort', terminate, { once: true });
    const timer = setTimeout(terminate, timeoutMs);
    timer.unref();
    child.on('error', (error) => {
      clearTimeout(timer);
      finish('failed', null, `无法启动：${error.message}`);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (durationMs >= timeoutMs && (signal === 'SIGKILL' || code === null)) {
        finish('failed', code, `超过 ${seconds(timeoutMs)}没有结束，已终止`);
        return;
      }
      if (code === 0) finish('passed', 0, '退出码 0');
      else finish('failed', code, code === null ? `被信号 ${signal ?? '未知'} 终止` : `退出码 ${code}`);
    });
  });
}

/**
 * 回合结束后跑一遍验证，产出证据（FR-REV-05）。
 * 没声明命令 → `missing`；被跳过或没被批准 → `skipped`。两种情况变更包都要明确写出“无验证证据”。
 */
export async function runVerification(input: VerifyInput): Promise<BoundEvidence> {
  const now = input.now ?? Date.now();
  const { verify, binding } = input;
  if (!verify || verify.length === 0) return missingEvidence(binding, now);
  if (input.skipped) {
    return {
      status: 'skipped',
      checks: [skippedCheck(verify, '用户跳过了这一轮验证，没有执行')],
      boundCheckpointId: binding.checkpointId,
      generatedAt: now,
      expiredAt: null,
      binding,
    };
  }
  // 每次执行前重新核对（FR-WS-08）：批准可能已经被撤回，命令也可能换了。
  const approved = await input.isApproved(verify);
  if (!approved) {
    return {
      status: 'skipped',
      checks: [skippedCheck(verify, `验证命令还没有得到批准，没有执行：${formatCommand(verify)}`)],
      boundCheckpointId: binding.checkpointId,
      generatedAt: now,
      expiredAt: null,
      binding,
    };
  }
  input.signal?.throwIfAborted();
  const result = await runCheck(verify, input);
  return {
    status: result.status,
    checks: [result.check],
    boundCheckpointId: binding.checkpointId,
    generatedAt: now,
    expiredAt: null,
    binding,
  };
}

/** 工作树状态是否已经不是产生证据时的那一个。 */
export function isEvidenceStale(evidence: BoundEvidence, currentFingerprint: string): boolean {
  return (evidence.status === 'passed' || evidence.status === 'failed') && evidence.binding.fingerprint !== currentFingerprint;
}

/**
 * 对照当前的工作树状态刷新证据（FR-REV-13）。验证之后工作区或分支头有了变化，证据标为“已过期”，
 * 原来的结果留在检查明细里供人查看。没有证据的证据不会过期。
 */
export function refreshEvidence(evidence: BoundEvidence, currentFingerprint: string, now = Date.now()): BoundEvidence {
  if (evidence.status === 'expired') {
    return evidence.expiredAt === null ? { ...evidence, expiredAt: now } : evidence;
  }
  if (!isEvidenceStale(evidence, currentFingerprint)) return evidence;
  return { ...evidence, status: 'expired', expiredAt: now };
}

/** 声明的验证是否全部跑过。 */
export function evidenceComplete(evidence: Evidence): boolean {
  return evidence.status === 'passed' && evidence.checks.length > 0 && evidence.checks.every((check) => check.status === 'passed');
}

/** 变更包上给证据写的一句话。没有证据时如实写“无验证证据”。 */
export function evidenceLabel(evidence: Evidence): string {
  switch (evidence.status) {
    case 'passed': {
      const ms = evidence.checks.reduce((sum, check) => sum + check.durationMs, 0);
      return evidenceComplete(evidence) ? `验证通过 · ${seconds(ms)}` : '验证通过（有未执行的验证）';
    }
    case 'failed':
      return '验证失败';
    case 'expired':
      return '证据已过期：验证之后工作区又有改动，需要重新验证';
    case 'skipped':
      return '无验证证据：验证被跳过';
    default:
      return '无验证证据：项目没有声明验证命令';
  }
}

/** DP-8。未声明命令的项目可以结束回合。声明了验证就必须有完整的通过证据。 */
export function threadStatusAfter(evidence: Evidence): 'ready' | 'readyUnverified' {
  if (evidence.status === 'missing' && evidence.checks.length === 0) return 'ready';
  return evidenceComplete(evidence) ? 'ready' : 'readyUnverified';
}

/** 默认是否建议合并。失败、过期都不建议；没有证据时默认也不建议，除非策略允许。 */
export function mergeAdvice(evidence: Evidence, policy: EvidencePolicy = {}): MergeAdvice {
  const reasons: string[] = [];
  let recommended = false;
  switch (evidence.status) {
    case 'passed': {
      if (!evidence.checks.length) {
        reasons.push('没有可核对的验证项');
        break;
      }
      const skipped = evidence.checks.filter((check) => check.status !== 'passed').length;
      if (skipped > 0) reasons.push(`有 ${skipped} 项验证没有执行，证据不全`);
      // 开了强制，就等于要求证据完整（FR-REV-08：证据不全不得合并）。
      recommended = skipped === 0 || !(policy.requireComplete || policy.enforce);
      break;
    }
    case 'failed':
      reasons.push('验证失败');
      break;
    case 'expired':
      reasons.push('证据已过期：验证之后工作区又有改动');
      break;
    case 'skipped':
      reasons.push('无验证证据：验证被跳过');
      recommended = policy.allowWithoutEvidence === true;
      break;
    default:
      reasons.push('无验证证据：项目没有声明验证命令');
      recommended = policy.allowWithoutEvidence === true;
  }
  return { recommended, reasons };
}

/**
 * 按策略决定能不能合并（FR-REV-08）。策略没开强制时一律放行，只是不建议；
 * 开了强制，只有证据完整且通过才放行。
 */
export function canMerge(evidence: Evidence, policy: EvidencePolicy = {}): MergeDecision {
  const advice = mergeAdvice(evidence, policy);
  if (policy.enforce !== true) return { allowed: true, reasons: advice.reasons };
  const allowed = advice.recommended;
  return { allowed, reasons: allowed ? [] : [...advice.reasons, '按证据策略不得合并'] };
}

/** 所有可能的状态，供界面与测试对照。 */
export const EVIDENCE_STATUSES: readonly EvidenceStatus[] = ['passed', 'failed', 'missing', 'expired', 'skipped'];
