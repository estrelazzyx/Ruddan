import type { PermissionMode } from './thread.ts';

/** 切换只接受已有的身份或驱动的默认程序。启动参数和环境由主机确定。 */
export interface ProviderTarget {
  driverId: string;
  instanceId: string | null;
  model: string | null;
  effort?: string;
  /** auto 在同一身份支持续接时沿用原生会话。fresh 从空会话开始。 */
  history: 'auto' | 'transfer' | 'fresh';
  maxChars: number;
}

export interface ProviderSwitchPreview {
  version: string;
  label: string;
  mode: PermissionMode;
  /** 目标程序的实际能力，供输入框在发送前更新可用操作。 */
  supportsImages?: boolean;
  supportsPlan?: boolean;
  history: 'native' | 'transfer' | 'none';
  /** 将作为背景发送的完整文字。原生续接与空会话均为空。 */
  context: string | null;
  stats: {
    originalRequest: 'full' | 'elided' | 'none';
    recentMessages: number;
    droppedMessages: number;
    keyActivities: number;
  } | null;
}

export interface SwitchMessage {
  threadId: string;
  target: ProviderTarget;
  expectedVersion: string;
  workMode?: import('./thread.ts').WorkMode;
  text: string;
  files?: { name: string; base64: string }[];
  mentions?: string[];
}
