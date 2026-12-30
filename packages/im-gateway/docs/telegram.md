# Telegram Bot API

## 配置和试用

1. 在 Telegram 的官方 [BotFather](https://core.telegram.org/bots/features#botfather) 创建机器人。打开 Ruddan 本机的 **设置 → 聊天机器人**，选择 Telegram，绑定项目、环境和允许操作的用户数字 ID。
2. 填写下表字段，保存后复制该机器人对应的回调路径。只让外部 HTTPS 地址转发 `/api/im/<bindingId>`，不能公开主机管理入口。
3. 按 [setWebhook](https://core.telegram.org/bots/api#setwebhook) 配置该 HTTPS 地址（端口 443、80、88 或 8443）和同一个 `secret_token`，将 `allowed_updates` 限制为 `["message","callback_query"]`。请在受控环境完成配置，避免把含令牌的 URL 放进浏览器记录、命令历史或日志。Ruddan 不会自动替你注册或替换已有 webhook。
4. 先由获准的成员打开私聊并发送 `/ruddan help`。收到帮助回复后再发 `/ruddan run 给发布流程补一项检查`。若用群聊，保留 Telegram 的[群隐私模式](https://core.telegram.org/bots/features#privacy-mode)，配置机器人用户名后发送 `/ruddan@Ruddan_Test_Bot run 核对版本`，把示例用户名换成实际名称。派活后可在原会话发 `/ruddan status`，在群里用 `/ruddan@Ruddan_Test_Bot status`。

| 字段 | 含义 |
| --- | --- |
| `botToken` | BotFather 签发的 Bot API 令牌，用于主动投递 |
| `secret` | 自行生成的 webhook 专用随机值，和注册时的 `secret_token` 一致。使用 1 到 256 个英文字母、数字、下划线或连字符 |
| `botUsername` | 群内定向命令使用的机器人用户名，可省略开头的 `@`。不填则忽略带用户名的命令 |

## 身份和审批

- [Update](https://core.telegram.org/bots/api#update) 的 `update_id` 是同一机器人下的去重键。用户白名单使用 `message.from.id` 或 `callback_query.from.id`。目标会话取 `message.chat.id`，群号可能为负，全部按十进制字符串保存。Telegram 不给此类回调签发时间戳，应用需要保留去重记录。
- 入站校验 `X-Telegram-Bot-Api-Secret-Token`。只接受可识别用户的文字和本会话审批按钮。频道、匿名代发、转发、编辑、其他机器人发言以及无法确定原会话的行内按钮不会派活。
- 使用 [sendMessage](https://core.telegram.org/bots/api#sendmessage) 发送纯文本，关闭链接预览。需要审批时附[内联按钮](https://core.telegram.org/bots/api#inlinekeyboardbutton)，每个值不超过 64 字节。点击后直接通过 [webhook 响应](https://core.telegram.org/bots/api#making-requests-when-getting-updates) 调用 [answerCallbackQuery](https://core.telegram.org/bots/api#answercallbackquery)，结束客户端等待。审批结果取决于 Ruddan 的会话、人员和待办校验。
- 支持普通私聊、群聊和带话题的消息。频道发布、频道私信、长轮询和聊天历史导入未接入。

## 在话题里操作

在论坛群的话题或机器人的私聊话题里发送任务，仍用群号或私聊 ID 配置授权。在原话题发送 `/ruddan status` 或使用审批按钮。另一个话题和群主区无法查到这里的任务或替它审批。

当入站 [Message](https://core.telegram.org/bots/api#message) 的 `is_topic_message` 为真时，Ruddan 保留 `message_thread_id`，并在 [sendMessage](https://core.telegram.org/bots/api#sendmessage) 时带上同一编号。普通引用回复不改变收件位置。缺少有效话题编号的消息会被拒绝，向已关闭话题投递失败后不会改发到主区。

## 排查

若私聊能用而群内没响应，先核对是否已把机器人加入群、用户名是否正确、发件人是否为可识别成员。若收不到任何事件，在平台侧核对 [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) 中的地址和最近一次错误，避免向他人提供令牌或完整查询结果。
