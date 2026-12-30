# 钉钉企业内部应用机器人

适合在企业内单聊，或在机器人所在的内部群里 @机器人。支持用互动卡片处理 Ruddan 的工具审批，也可只用文字。使用企业内部应用的 HTTP 模式。钉钉原生审批单、群自定义 Webhook 和 Stream 不在本接入范围内。

## 配置

1. 参照[配置企业机器人](https://open.dingtalk.com/document/dingstart/configure-the-robot-application)，创建企业内部应用并启用机器人。给应用开通「企业内机器人发消息权限」`qyapi_robot_sendmsg`，限制可见范围。需要群聊时，再[把机器人添加到群](https://open.dingtalk.com/document/dingstart/add-robot-to-group)。
2. 在 Ruddan 本机 **设置 → 聊天机器人** 选择钉钉，填写下表三项。将项目、环境和可操作成员绑定到该机器人。白名单填成员的 `userId`，保留前导零。回调地址只开放本绑定对应的 `/api/im/<bindingId>`。
3. 在钉钉机器人配置选择 **HTTP 模式**，将消息接收地址设为本机器人的外部 HTTPS 回调地址。仅向外转发指定的回调路径，保留原始请求体及请求头。先发布机器人，再发布应用。参见[接收消息与地址校验](https://open.dingtalk.com/document/dingstart/robot-receive-message)。

| Ruddan 字段 | 从钉钉开发者后台取得的值 |
| --- | --- |
| `appKey` | 企业内部应用的 Client ID |
| `appSecret` | 同一应用的 Client Secret，用于接收验签与获取发送凭证 |
| `robotCode` | 企业内部应用的机器人编码 |

## 配置审批卡片

1. 在同一应用申请互动卡片实例写权限。按[钉钉创建并投放卡片接口](https://open.dingtalk.com/document/development/create-and-deliver-cards)发布一个支持目标场景的模板。正文用纯文本完整展示 `detail`，不要限制行数或把选项放在被截断的审批内容下方。另绑定标题 `title` 和两个按钮的文案 `approveLabel`、`rejectLabel`。
2. 两个按钮都选事件回调。只允许本次的按钮将参数 `action` 设为 `ruddan_approve`，拒绝按钮设为 `ruddan_reject`。每次点击对应一个按钮 ID。也可直接用这两个值作为按钮 ID，省去参数。不要在按钮参数中填任务号、成员、会话或私钥。见[按钮回调字段与签名](https://dingtalk.apifox.cn/doc-3595405)。
3. 由该应用管理员[注册卡片回调地址](https://open.dingtalk.com/document/development/register-card-callback-address)。使用独立的 `callbackRouteKey` 和 `apiSecret`，`callbackUrl` 填当前机器人的完整 HTTPS 回调地址，与文字消息共用同一个绑定路径。首次注册保留 `forceUpdate=false`。已有路由请先核对归属和现有配置。Ruddan 保存资料时不会改动钉钉后台。
4. 本机打开「设置 → 聊天机器人」，编辑凭据，展开「钉钉审批卡片（选填）」。四项都填写后，在权限设置里指定审批人并勾选「在会话里使用审批卡片」。四项都留空或关掉开关时使用文字命令。已有机器人的凭据不会回显，更换时需重新填齐。

| 设置 | 对应的钉钉字段 |
| --- | --- |
| 卡片模板 ID | 已发布的 `cardTemplateId`，包含模板标识本身的后缀 |
| 卡片回调路由键 | `callbackRouteKey` |
| 卡片回调密钥 | 卡片回调专用的 `apiSecret`，与应用的 `appSecret` 分开保存 |
| 企业 ID | 安装该应用的企业 `corpId` |

核对时可对照下面的合成示例。`content` 在实际 HTTP 请求里是 JSON 字符串，解码后「仅允许本次」应得到以下字段。

```json
{"cardPrivateData":{"actionIds":["button1"],"params":{"action":"ruddan_approve"}}}
```

收到卡片后，先看任务号、完整请求和会话。仅第一次有效决定会交给智能体。旧消息可能仍显示按钮，请以会话里的处理回执或 Ruddan 当前状态为准。超过 24 小时、绑定已更换、待办已解决或打开了隐私模式时，旧审批失效。私聊收件人本人无审批权限时，只提示回到 Ruddan 核对。

若使用[独立收件机](receiver.md)，两端的凭据和卡片四项要保持一致，文字和卡片的回调地址都指向收件机。执行主机离线时请勿反复点击，决定不会留到重连后执行。

## 成员、会话和命令

| 用途 | 应填的标识 | 合成示例 |
| --- | --- | --- |
| 成员白名单 | 回调的 `senderStaffId` | `0012` |
| 单聊投递 | `user:` 加成员 ID | `user:0012` |
| 群聊投递 | `group:` 加群的 `openConversationId`，即回调中的群会话 `conversationId` | `group:cidExample==` |

在单聊里发送 `ruddan run 为报表补一组测试`。在群里先 @机器人，再发送命令。在原会话发 `ruddan status` 查询进度。如果通知附有审批命令，核对任务、来源和待办标识，仅回复其中一条，例如 `ruddan approve job_1` 或 `ruddan reject job_1`。群内正文对所有群成员可见，涉及敏感任务时选用单聊或仅发送通用通知。

只处理可识别内部成员的文字消息。未发布的应用或外部成员可能没有 `senderStaffId`，适配器会忽略这些消息。昵称、管理员标记和加密的 `senderId` 都无法代替成员 ID。两个企业标识同时存在且不一致时也会忽略。详见[机器人接收消息字段](https://open.dingtalk.com/document/development/receive-message)。

## 回调与投递

- 钉钉向回调地址发 POST。按[接收消息协议](https://open.dingtalk.com/document/development/receive-message)核验 HTTP 头中的 `timestamp` 和 `sign`。时间为毫秒，默认容许偏差一小时。用应用密钥对时间戳、换行和同一密钥进行 HMAC-SHA256 运算，再用 Base64 表示。该协议的签名**不覆盖请求正文**。反向代理必须保护入站 HTTPS 和转发链路，不要记录签名、会话 Webhook 或消息原文。
- HTTP 机器人接收模式没有独立的 GET 握手。验签通过后，普通消息的同步回执为 HTTP 200 和 `{"msgtype":"empty"}`，后续通知走主动发送。用每个机器人收到的 `msgId` 识别重投。参见[消息发送与接收类型](https://open.dingtalk.com/document/development/robot-message-type)。
- 通过[企业内部应用访问凭证接口](https://open.dingtalk.com/document/development/obtain-the-access-token-of-an-internal-app)按应用缓存令牌，发送时只将令牌放入指定的请求头。适配器调用[群聊消息接口](https://open.dingtalk.com/document/development/the-robot-sends-a-group-message)或[单聊消息接口](https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches)。单聊每次只指定一个成员。两种消息均采用 `sampleText`，序列化后的模板参数在本适配器中最多 15,000 字节。不会访问回调提供的 `sessionWebhook`。
- 卡片调用 `POST /v1.0/card/instances/createAndDeliver`，使用 HTTP 回调和成员 ID，目标为单聊或群聊之一。接收时独立核验 `x-ddpaas-signature-timestamp` 与 `x-ddpaas-signature`，从已授权的会话和 `outTrackId` 核对来源，再校验企业、点击者和当前待办。卡片签名也不覆盖正文，HTTPS 转发链路需可信。
- 文字投递检查 `processQueryKey`，卡片要求平台返回匹配的实例 ID 和单项投放成功结果。平台受理不代表已读。若结果不明，不会自动补发一份文字审批。排查时先检查权限、模板、卡片路由与消息记录。

## 本地核对

在仓库根运行 `node --test --test-concurrency=1 "packages/im-gateway/src/platforms/dingtalk*.test.ts" apps/server/test/im-dingtalk-card.test.ts`。用例只用合成请求、本机回环与模拟出口。公网回调、租户权限、模板布局和实际送达仍需在部署环境核实。
