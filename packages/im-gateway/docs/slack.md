# Slack 应用

## 配置和试用

1. 在 Slack 新建应用并为试用工作区安装 Bot。按需授予 `chat:write`、`app_mentions:read`、`im:history` 和 `commands`。只给会话需要的范围。需要在频道收发消息时，将机器人加入相应频道。
2. 在 Ruddan 本机 **设置 → 聊天机器人** 填入下表字段，绑定项目、环境和允许操作的用户 ID。仅将该绑定的 `/api/im/<bindingId>` 对外提供为 HTTPS 回调。
3. 在 [Events API](https://docs.slack.dev/apis/events-api/) 中填入该地址，完成 [URL 验证](https://docs.slack.dev/reference/events/url_verification/)。订阅 [app_mention](https://docs.slack.dev/reference/events/app_mention/) 以接收频道提及，按需订阅 `message.im` 以接收私聊。避免同时订阅会重复投递同一句话的多组事件。
4. 在 Interactivity & Shortcuts 里启用交互并设置同一地址，用于[审批按钮](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload/)。需要斜杠命令时另行注册 [`/ruddan`](https://docs.slack.dev/interactivity/implementing-slash-commands/)，Request URL 也采用这个地址。
5. 在私聊中发送 `ruddan run 总结本次改动`，在频道中先提及机器人，或使用 `/ruddan run 总结本次改动`。发 `/ruddan status` 查询本会话中自己发起的任务。同一套应用签名凭据请只用于受控的单工作区配置。

| 字段 | 来源 |
| --- | --- |
| `secret` | 应用 Basic Information 中的 Signing Secret |
| `botToken` | 当前工作区的 Bot User OAuth Token，用于发到指定会话 |

## 在讨论串里操作

在回复里提及机器人后发送 `ruddan run 核对版本`，随后在同一讨论串提及机器人并发送 `ruddan status`。进度和审批限原讨论串。只带频道 ID 的斜杠命令按频道主区处理。

Ruddan 按 Slack 的[消息与讨论串规则](https://docs.slack.dev/messaging/retrieving-messages/)区分父消息和回复。回复的 `thread_ts` 与消息自身的 `ts` 不同。Ruddan 在[发送提醒](https://docs.slack.dev/reference/methods/chat.postMessage/)时使用原始父消息时间戳，关闭广播。[按钮回调](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload/)按按钮所在消息核对讨论串。重发也只会发往原位置。

## 身份、校验与去重

所有事件先按 [Slack 签名规范](https://docs.slack.dev/authentication/verifying-requests-from-slack/)检查时间戳和原始字节，默认允许 5 分钟的时差。互动和斜杠命令走表单编码，请避免代理先解码或改变字段顺序。重复表单字段、缺失发起人或相互矛盾的会话标识会被拒绝。

| 入口 | 成员白名单 | 会话 | 去重键 |
| --- | --- | --- | --- |
| 提及或文字事件 | `event.user` | `event.channel` | `event_id` |
| 斜杠命令 | `user_id` | `channel_id` | `trigger_id` |
| 按钮 | `user.id` | `channel.id` 或 `container.channel_id` | 会话、点击者和 `action_ts` 组合，缺少时间时取 `trigger_id` |

机器人发言、消息编辑和其他消息子类型会被忽略。除 URL 验证外，同步应答为 HTTP 200 和空正文。后续提醒使用 [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage/) 发送，关闭链接预览，按钮有独立标识，不访问回调中的 `response_url`。若只收到私聊消息，请核对频道成员关系、提及订阅、应用权限和重新安装状态。
