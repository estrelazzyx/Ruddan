import type { ForegroundSample } from '@marina/terminal-host';
import type { ForegroundKind, TerminalKind } from './types.ts';

/** 超过这个岁数的样本不再拿来下结论。 */
export const DEFAULT_MAX_SAMPLE_AGE_MS = 1000;

export interface ForegroundQuestion {
  /** 输出帧上带的那份样本。 */
  sample: ForegroundSample | null;
  /** 终端会话领头进程的编号：用户终端的 shell，或智能体终端里跑的那个程序。 */
  leaderPid: number | null;
  kind: TerminalKind;
  now: number;
  /** 哪些程序名算智能体。由调用方给，这里不内置任何一家厂商的名字（DP-3）。 */
  agentPrograms?: ReadonlySet<string>;
  maxAgeMs?: number;
}

/**
 * 现在终端的前台是谁（FR-TRM-06）。
 *
 * 这是推断，不是事实，所以有四种结果，而不是硬分成两类：
 * - shell：用户终端里，shell 自己在前台，多半是在等输入；
 * - agent：智能体在前台。智能体终端里是那个程序自己；用户终端里是用户从命令行启动的、名字在名单里的程序；
 * - other：别的前台任务，比如用户正在跑的一条命令；
 * - unknown：没有样本，或样本太旧。拿不准就说拿不准。
 */
export function classifyForeground(input: ForegroundQuestion): ForegroundKind {
  const { sample } = input;
  if (sample === null || input.leaderPid === null) return 'unknown';
  if (input.now - sample.sampledAt > (input.maxAgeMs ?? DEFAULT_MAX_SAMPLE_AGE_MS)) return 'unknown';
  if (sample.pgid === input.leaderPid) return input.kind === 'agent' ? 'agent' : 'shell';
  if (input.kind === 'agent') return 'other';
  const name = sample.name;
  const programs = input.agentPrograms;
  return name !== '?' && programs !== undefined && programs.has(name) ? 'agent' : 'other';
}
