# @marina/notify-core 交接（WP-10 通知）

服务端已接入通知引擎。入口在 [Notifications](../../apps/server/src/notifications/index.ts)，持久化由 [NoticeQueue](../../apps/server/src/notifications/queue.ts) 负责，浏览器推送由 [PushDelivery](../../apps/server/src/notifications/push.ts) 负责。浏览器和 macOS 应用的本机提醒由[前端通知模块](../../apps/web/src/features/notifications/LocalNotifications.tsx)读取记录后触发。用户操作见[查看通知与开启提醒](../../README.md#查看通知与开启提醒)。

## 通知从哪里来

| 来源 | 处理方式 |
| --- | --- |
| 收件箱变动 | `signalFromInboxEntry` 把审批、提问、审查、失败条目对应到四类通知。等待超时条目不单独提醒。 |
| 线程状态 | 缺少对应收件箱条目时，按当前线程状态补记就绪和失败。包括 `idle` 下的 `turn:completed` 和 `turn:error`。复验与证据过期沿用当前回合的审查卡，不产生新的就绪提醒。 |
| 额度限制 | `rate.limited` 触发额度提醒，同一线程相同重置时间只记一次。到重置时间后标为已处理，未给重置时间则按一天计。 |
| 启动及定期核对 | 服务启动时立即核对，之后每 10 秒再核对一次。已从收件箱消失的条目标为已处理。归档或新一轮开始时，结束该线程没有待办标识的旧提醒。 |

## 合并、静音和隐私

1. 每条信号有稳定的 `key`。队列已包含该标识时跳过。关闭总开关或某一类别时，`engine.ingest` 不入队，服务端仍将该记录写入 SQLite 并设置 `muted`。关掉类别还会取消对应合并窗口。重新开启不会补推已静音的记录。
2. Web Push 每类从首条起计时 60 秒。审批和提问的第一条立即尝试发送。首发失败后，定期核对可以在合并窗口结束前重试。其余消息等窗口结束后按类别合并。发送前重新筛选未读、未处理、未送达的记录。引擎把本批记录的修订号传给 `Sink.deliver`，服务端再按订阅分别筛选。
3. 免打扰按主机本地时间计算。期间不发送，窗口到期则延至免打扰结束。提前解除时会重新检查已到期的窗口。主机启动及定期执行的 `catchUp()` 只补最近 24 小时内仍待发送且不在合并窗口中的记录。已读或已处理的条目不会再次发送。
4. 通知只使用标题和事件类别等必要信息，不拼入命令、工具输出或项目路径。隐私模式使用 `genericContent`，不带标题、项目名或跳转目标。已登录用户仍能在通知记录中查看线程标题。
5. 本机提醒按设备本地时间判断免打扰，[首次读取](../../apps/web/src/features/notifications/feed.ts)只记下最新修订号。重连时按修订号正序分批拉取未读且未静音的记录，以第一页看到的最新修订号为本次上限。页面或桌面窗口在后台时才提醒，分钟内同类新消息沿用同一标签并静音更新。已订阅 Web Push 的浏览器抑制本机重复提醒。

## 通知记录与权限

`notifications` 表使用自增的 `revision` 排序。只持久化标识、类别、时间、状态和投递信息。读取时关联线程表，处理标题中的敏感内容和控制字符。改状态或记送达时间不改变修订号，因此仅按新修订号取增量不能发现旧记录状态变化，客户端需要刷新当前页。

| 接口 | 行为 |
| --- | --- |
| `notification.list` | 需要 `thread:read`。可传 `after`、`before`、`newestFirst` 和 `limit`，两个游标都不含边界。传 `alertsOnly: true` 时只返回未读且未静音的记录。默认 50 条，上限 200 条。返回 `records`、`revision` 和 `hasMore`。受限会话只返回授权线程的记录和该线程的最新修订号。 |
| `notification.ack` | 需要 `thread:read` 和 `thread:write`，拒绝访客。一次至多 200 个 `ids`，返回本次实际变更的数量 `changed`。重复确认不再计数。 |

`pending` 表示未读，`acknowledged` 表示已读，两者都还没处理。标为已读在设备间共享，不会批准请求或回答问题。原待办结束后记录变为 `resolved`，七天后清理。删除线程时外键会级联删除相关记录。

## 验证与限制

从 `marina/` 运行以下命令，覆盖 FR-NTF-01、02、03、06、08、09、10、11 的队列、权限、静音、合并、重启恢复、推送和本机提醒逻辑。

```sh
node --test 'packages/notify-*/src/*.test.ts' 'apps/web/src/features/notifications/*.test.ts' apps/server/test/notifications.test.ts apps/server/test/push-worker.test.ts apps/web/src/lib/notification-pair.integration.test.ts
```

- 测试验证审批首条立即触发、五次就绪合并为一次。推送服务接受请求不能证明手机已展示，配对手机三秒内收到审批的 p95 仍需实测。
- 免打扰按本地时钟判断，结束时顺着实际时间找第一个非静音的整分钟。测试覆盖夏令时跳时、回拨和跨午夜。
- 原生 iOS 和 Android 推送、通知操作按钮、小组件与国内厂商推送通道仍未接入。
