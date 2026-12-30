# 飞书企业自建应用

## 配置和试用

1. 在飞书开放平台创建企业自建应用，启用机器人。在[交互机器人指引](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start)列出的权限中，按需开通单聊消息、群内提及和以应用身份发送消息。限制应用可用范围，发布并完成企业侧授权。
2. 在 Ruddan 本机 **设置 → 聊天机器人** 选择飞书，配置项目、环境、成员白名单及下表字段。给每个机器人单独分配一个 HTTPS 回调地址，外部仅转发 `/api/im/<bindingId>`。
3. 在飞书的「事件与回调」中选用开发者服务器接收模式。事件订阅和回调订阅都指向上一步的精确地址。分别开通[接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) `im.message.receive_v1` 和[卡片回传交互](https://open.feishu.cn/document/feishu-cards/card-callback-communication) `card.action.trigger`。旧版卡片回调和长连接没有接入。
4. 由获准的成员私聊发 `ruddan run 看一下今天的失败项`。群内先 @机器人，再发送命令。在原会话发 `ruddan status` 查询进度。审批消息可直接点批准或拒绝，隐私模式下请打开 Ruddan 处理。

| 字段 | 用途 |
| --- | --- |
| `appId` | 自建应用的 App ID，回调目标也必须匹配 |
| `appSecret` | App Secret，用于申请本租户访问凭证 |
| `token` | 事件与回调配置中的 Verification Token |
| `secret` | 事件与回调配置中的 Encrypt Key。平台启用加密时填写，建议启用 |

## 身份、校验与去重

- URL 首次验证核对 Verification Token，并在响应体回送 `challenge`。普通 V2 事件使用 `header.token`、`header.app_id` 校验身份。加密事件还先检查时间戳、随机串和原始字节上的签名，再用 Encrypt Key 派生的密钥与每条消息独立的向量解密。参见[事件验证与解密](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case)和[回调校验](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)。
- 去重键为 `header.event_id`。普通消息的白名单字段为 `event.sender.sender_id.open_id`，目标取 `event.message.chat_id`。卡片采用 `event.operator.open_id` 和 `event.context.open_chat_id`。不要把应用间不同的 Open ID 混用。卡片更新用的 `event.token` 不作为身份凭据。
- 仅接收用户文字及本应用的按钮回传。即时回执为空 JSON 对象。按[事件处理指引](https://open.feishu.cn/document/server-side-sdk/nodejs-sdk/invoke-server-api)快速响应，服务端另行处理任务和审批。
- 主动投递先申请[企业自建应用访问凭证](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal)，再按 [chat_id 发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)。审批使用交互卡片，普通提醒是纯文本。消息内容和卡片以字符串形式写入 `content`。仅在平台明确报告凭证失效时补取一次，网络中断和未知结果不会自动重发。

## 排查

只收到消息但按钮无响应时，优先检查是否也配置了卡片回调、两处地址是否一致，以及反向代理是否保留签名相关头和原始字节。遇到[权限或访问凭证错误](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code)，先核对应用是否已发布、机器人是否在目标群、授权范围是否包含该用户。当前使用中国大陆飞书域名，未接入国际版 Lark 和应用商店多租户授权。
