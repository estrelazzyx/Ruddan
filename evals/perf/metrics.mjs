// 需求 §7.1 和 §7.5。只对明确指定的样本负载作比较，传输按 UTF-8 字节计。
export function percentile(values, p = 0.95) {
  if (!values.length || !values.every(Number.isFinite) || !(p > 0 && p <= 1)) {
    throw new RangeError('分位数需要非空有限样本和有效分位');
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}

export const serverLimits = {
  // 需求中的硬指标。内存按十进制 MB 计算。
  startupMs: ['冷启动至首次 RPC 应答', '<=', 1500, 'ms'],
  createMs: ['新建空闲线程最慢应答', '<=', 300, 'ms'],
  idleMB: ['服务端空载 RSS', '<=', 150, 'MB'],
  threadMB: ['每个新增空闲线程 RSS 增量', '<=', 0.5, 'MB'],
  idleEvents: ['单客户端空闲峰值', '<=', 5, '条/秒'],

  // 项目回归预算。交付时延止于 Web 订阅回调，渲染单独测量。
  liveMs: ['增量交付 p95', '<', 100, 'ms'],
  eventsPerSecond: ['实时端到端吞吐', '>=', 200, '条/秒'],
  recoverMs: ['三端同时重连至全部追平', '<=', 1500, 'ms'],
  coldBytes: ['线程冷打开', '<=', 65536, 'B'],
  coldRows: ['线程冷打开', '<=', 200, '条'],
  historyBytes: ['向前翻页', '<=', 65536, 'B'],
  historyRows: ['向前翻页', '<=', 200, '条'],
  replayBytes: ['恢复单页峰值', '<=', 131072, 'B'],
  replayRows: ['恢复单页峰值', '<=', 500, '条'],
  deviceBytes: ['恢复单设备合计峰值', '<=', 229376, 'B'],
  deviceRows: ['恢复单设备合计峰值', '<=', 820, '条'],
};

const operators = {
  '<=': (value, cap) => value <= cap,
  '<': (value, cap) => value < cap,
  '>=': (value, cap) => value >= cap,
};

export function check(values, limits) {
  return Object.entries(limits).map(([key, [name, op, limit, unit]]) => {
    const value = values[key];
    const valid = Number.isFinite(value) && value >= 0;
    return { key, name, value: valid ? value : null, op, limit, unit, pass: valid && operators[op](value, limit) };
  });
}

export function render(report) {
  return report.checks.map(({ name, value, op, limit, unit, pass }) =>
    [pass ? '通过' : '失败', name, value === null ? '缺失' : Number(value.toFixed(4)), op, limit, unit].join(' ')
  ).join('\n');
}
