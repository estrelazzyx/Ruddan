import type { DelegationState } from '../../../lib/transport.ts';

export const states: Record<DelegationState, [string, string]> = {
  starting: ['启动中', 'Starting'], running: ['执行中', 'Running'], waiting: ['等待处理', 'Waiting'],
  stopping: ['正在停止', 'Stopping'], stopped: ['已停止', 'Stopped'], completed: ['已完成', 'Completed'],
  failed: ['失败', 'Failed'], circuitOpen: ['启动已熔断', 'Start blocked'],
  unknown: ['状态未知', 'Unknown'], pending: ['等待重试', 'Ready to retry'],
};
