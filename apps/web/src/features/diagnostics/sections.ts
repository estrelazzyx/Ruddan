export const sections = [
  { section: 'stages', method: 'diagnostics.run', title: 'stagesTitle', keywords: 'connection stages health troubleshoot 连接 排查 链路 时钟' },
  { section: 'errors', method: 'diagnostics.run', title: 'errorsTitle', keywords: 'recent errors failure 最近错误 失败' },
  { section: 'activity', method: 'activity.list', title: 'activityTitle', keywords: 'activity log tools commands duration 活动日志 工具 命令 耗时' },
  { section: 'usage', method: 'usage.summary', title: 'usageTitle', keywords: 'usage cost tokens quotas 用量 费用 成本 额度 价格' },
  { section: 'export', method: 'env.status', title: 'exportTitle', keywords: 'diagnostics export bundle 导出 诊断包' },
] as const;
