/**
 * 线程的隔离标识（FR-PRM-13、G-10）。
 *
 * 完全访问意味着智能体做事不再经过人：这时它有没有被隔离开，必须让人一眼看见。
 * 没有沙箱就是“未隔离”；启用了沙箱执行（FR-WS-10）才是“沙箱”。
 * 其余模式不标：工作树只是文件上的分工，不是隔离，不能标成“沙箱”让人放心。
 */
import type { PermissionMode } from '@marina/contracts';

export type Isolation = 'unisolated' | 'sandboxed';

/** 界面上显示的字。 */
export const ISOLATION_LABELS: Readonly<Record<Isolation, string>> = Object.freeze({ unisolated: '未隔离', sandboxed: '沙箱' });

/** 标识旁边的一句话，点开或悬停时给人看。 */
export const ISOLATION_DETAILS: Readonly<Record<Isolation, string>> = Object.freeze({
  unisolated: '完全访问，没有沙箱：智能体读写这台机器上的文件、运行命令都不再经过你',
  sandboxed: '完全访问，在沙箱里运行：智能体能做的事受沙箱限制（实验特性）',
});

export interface IsolationView {
  isolation: Isolation;
  label: string;
  detail: string;
}

export interface IsolationInput {
  /** 线程此刻的运行模式。没定过（null）按不标处理。 */
  mode: PermissionMode | null;
  /** 这个线程有没有启用沙箱执行。没有这一项、或者不确定，一律当作没有：拿不准时不能说“沙箱”。 */
  sandbox?: boolean | null;
}

/** 给界面的一项；不该标的时候是 null。纯函数，不读库。 */
export function isolationView(input: IsolationInput): IsolationView | null {
  if (input.mode !== 'fullAccess') return null;
  const isolation: Isolation = input.sandbox === true ? 'sandboxed' : 'unisolated';
  return { isolation, label: ISOLATION_LABELS[isolation], detail: ISOLATION_DETAILS[isolation] };
}
