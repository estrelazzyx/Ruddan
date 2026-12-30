# Discord 应用交互

## 配置和试用

1. 创建 Discord 应用与 Bot，将其安装到试用服务器，启用 `applications.commands` 和 `bot`，只在需要的频道允许机器人查看频道和发送消息。
2. 在 Ruddan 本机 **设置 → 聊天机器人** 选择 Discord，绑定项目、环境与成员白名单，填写下表三项。仅将该机器人的 `/api/im/<bindingId>` 公开为 HTTPS 回调地址。
3. 将地址填入应用的 Interactions Endpoint URL，完成 [PING 验证](https://docs.discord.com/developers/interactions/overview)。本接入使用 HTTP Interactions，普通频道文字和 Gateway 事件不会触发任务。
4. 按[应用命令文档](https://docs.discord.com/developers/interactions/application-commands)注册聊天输入命令 `ruddan`。设置 `run`、`approve`、`reject`、`status`、`help` 五个子命令。前三项各带一个必填字符串参数，依次接收任务描述或审批标识。`status` 可带一个可选的字符串参数 `ref`，指定回执中的任务号，留空则列出最近的任务。也可以用一个字符串选项传入 `run 核对测试`。注册命令由应用管理员完成。
5. 注册不带参数的 `help` 子命令，在已授权的频道选择 `/ruddan help`。先核对是否在原频道收到机器人帮助，交互的私密提示只表示请求已到。再选择 `/ruddan run` 并输入描述。出现审批时，点击消息下的按钮或使用对应子命令。查询进度时选择 `/ruddan status`。群内的进度回复对频道内成员可见。

使用[自托管收件机](receiver.md)时可另注册 `cancel` 子命令，带一个必填的字符串选项 `ref`。在原频道使用 `/ruddan cancel` 并填入排队回执中的 `Q-` 编号。只有发起人可以在同步前撤回。已交给执行主机的任务请在本机核对。

| 字段 | 用途 |
| --- | --- |
| `appId` | 数字 Application ID，以字符串保存 |
| `publicKey` | 应用的 Public Key，64 位十六进制，校验签名 |
| `botToken` | Bot Token，供机器人向指定频道主动发消息 |

## 身份、校验与去重

- 校验 `X-Signature-Ed25519`、`X-Signature-Timestamp` 和原始字节，签名无效时返回 401。正常交互还要求 `application_id` 对应配置。交互的 `id` 作为同一绑定下的去重键。
- 用户白名单填 `member.user.id`，私聊取 `user.id`。主动通知只使用 `channel_id`，不接受任意回调 URL。以上 ID 保持十进制字符串。
- 按[交互回执规范](https://docs.discord.com/developers/interactions/receiving-and-responding)立即回应。PING 返回类型 1，命令返回类型 4 的私密接收提示，按钮使用类型 6。提示只代表收到请求，服务端仍会验证用户权限、会话与待办。
- 主动投递使用[创建频道消息](https://docs.discord.com/developers/resources/message#create-message)，禁用全体、角色和用户提及解析，并关闭链接预览。审批使用[消息按钮](https://docs.discord.com/developers/components/reference#button)，不保留交互令牌。

能看到命令但收不到消息时，请核对机器人能否访问并向该频道发消息。只安装应用命令而未授予 Bot 频道访问权限时，交互回执可能成功，主动投递仍会失败。
