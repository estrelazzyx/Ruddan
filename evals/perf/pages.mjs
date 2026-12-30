// 路由、名称、首个可见元素、必须成功的请求、下行预算（KiB）。首屏与路由切换分开记录。
export const pages = [
  ['/threads/:threadId', '线程详情', '.m-composer__textarea:enabled', 'thread.history', 96],
  ['/review/:threadId', '审查变更', '.m-review__scroll', 'change.get', 160],
  ['/inbox', '收件箱', '.m-inbox h1', 'inbox.list', 8],
  ['/threads', '线程列表', '.m-threads .m-page-head__count', 'thread.list', 8, '.m-threads__row[href="#/threads/perf"]'],
  ['/review', '审查队列', '.m-review__item', 'inbox.list', 8, '.m-review__item[href^="#/review/perf?"]'],
  ['/dispatch', '跨环境派活', '.m-dispatch h1', 'provider.adapters', 8],
  ['/worktrees', '工作树', '.m-wt h1', 'git.worktrees', 4],
  ['/notifications', '通知记录', '.m-settings h1', 'notification.list', 8],
  ['/diagnostics', '诊断', '.m-diag h1', 'usage.summary', 16],
  ['/settings', '设置', '.m-settings h1', 'settings.get', 12],
  ['/settings/pairing', '设备配对与共享', '.m-pair__intro', 'session.list', 12],
  ['/settings/notifications', '通知设置', '.m-settings [data-section="notices"]', 'settings.get', 8],
  ['/welcome', '首次使用向导', '.m-welcome h1', 'onboarding.get', 8],
  ['/guest', '无凭据访客提示', '.m-guest__notice h1', null, 1],
].map(([path, name, selector, required, kib, directoryRow]) => ({ path, name, selector, required, directoryRow, budget: kib * 1024 }));
