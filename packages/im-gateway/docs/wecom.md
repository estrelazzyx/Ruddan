# 企业微信自建应用

适合本企业成员在自建应用会话里发文字任务、收取通知、回复审批。当前只支持单个成员的应用消息。群机器人 Webhook、智能机器人长连接、文件和原生审批单不在此接入范围内。

## 配置

1. 在企业微信管理后台创建并启用自建应用，将试用成员加入可见范围。按企业策略设置允许调用应用 API 的出口 IP。
2. 打开应用的「接收消息」配置，生成 Token 和 EncodingAESKey。在 Ruddan 本机 **设置 → 聊天机器人** 选择企业微信并填写下表五项，绑定目标项目、环境和成员白名单。各值按字符串保存。回调地址只开放本绑定对应的 `/api/im/<bindingId>`。
3. 将当前机器人的外部 HTTPS 回调地址填入企业微信，保存配置。代理只向外开放该回调路径，转发 GET 和 POST，完整保留查询参数和 XML 正文。回调地址验证需要在 1 秒内完成。详见[回调配置](https://developer.work.weixin.qq.com/document/path/90930)。

| Ruddan 字段 | 企业微信配置 |
| --- | --- |
| `corpId` | 本企业的 CorpID |
| `agentId` | 自建应用的数字 AgentID |
| `corpSecret` | 该自建应用的 Secret，用于获取主动发送凭证 |
| `token` | 接收消息配置中的 Token，用于回调验签 |
| `encodingAesKey` | 接收消息配置中的 43 个字符的 EncodingAESKey |

成员白名单和单聊投递目标都填企业内成员 **UserID**，例如 `member.001`。适配器取解密后 `FromUserName` 的值，保留大小写。单次发送限一个成员，拒绝 `@all` 和用竖线连接的成员列表。参照[普通消息格式](https://developer.work.weixin.qq.com/document/path/90239)区分成员 ID、企业 ID 和应用 ID。

## 发任务和审批

在应用会话里发 `ruddan run 检查今天的构建`，用 `ruddan status` 查看自己的进度。对照消息中的任务号和完整请求，再决定是否允许本次操作。

- 默认使用企业微信自建应用的[按钮交互型模板卡片](https://developer.work.weixin.qq.com/document/path/90236)。无需新建审批模板。应用须已配置接收回调，成员须有当前会话的审批权限。点「仅允许本次」或「拒绝」后，在同一个应用会话查看处理回执。卡片本身不回写，旧按钮仍可见时以处理回执和 Ruddan 的待办状态为准。
- 关闭卡片审批后，使用消息里提供的完整文字命令，例如 `ruddan approve job_2` 或 `ruddan reject job_2`。这里的标识来自该条审批消息，不能用任务号替代。客户端无法显示卡片时，可直接回到 Ruddan 处理已发出的请求。
- 按平台的显示建议，超过 160 字的请求改用完整文字与命令。若文字仍放不下、内容有双向覆盖字符、选项不适合一次性决定，或收件人本人没有审批权限，请在 Ruddan 核对。隐私模式只发通用提醒。
- 卡片和文字共用一项决定，首次有效处理后即失效。自待办通知生成满 24 小时、绑定变更、停止任务或打开隐私模式后，旧请求不能继续在聊天里审批。关闭隐私模式也不会恢复旧卡。

## 回调与投递

- 按[加解密方案](https://developer.work.weixin.qq.com/document/path/90968)校验 `msg_signature`。对 Token、时间戳、随机串和密文排序并拼接，按协议计算 SHA-1 十六进制摘要。验签通过才解开 AES-256-CBC 信封，并核对接收方为本企业 CorpID。Ruddan 默认允许主机时钟与回调时间相差 5 分钟，请保持时钟同步。
- 校验地址时只回显解密后的 `echostr` 原文，不附加引号或换行。按[回调字段说明](https://developer.work.weixin.qq.com/document/path/90930)核对 POST 的外层 CorpID，外层有 AgentID 时一并核对。解密后必须同时匹配本企业和本应用。读取普通消息的 XML 直系字段，允许 CDATA 和 XML 预定义字符实体，拒绝文档类型声明、嵌套字段及重复字段。文本消息的 64 位 `MsgId` 始终作为字符串保留，用于识别重复推送。
- [模板卡片按钮事件](https://developer.work.weixin.qq.com/document/path/90240)使用 `template_card_event`。只接收 `button_interaction`，将 `TaskId`、`EventKey` 与接收成员和当前待办核对。每次显式投递有独立任务号。同一按钮重复点击只处理一次，换按钮也不能覆盖已经生效的决定。无需保留平台的 `ResponseCode`。
- 成功接收后立即返回 HTTP 200 空正文，异步回复走[发送应用消息](https://developer.work.weixin.qq.com/document/path/90236)。企业微信超过 5 秒未收响应可能重投，参见[接收消息概述](https://developer.work.weixin.qq.com/document/path/90238)。
- 依照[获取 access_token](https://developer.work.weixin.qq.com/document/path/91039)按企业和应用区分凭证、按有效期缓存。**不要记录完整的 API 请求 URL**，获取和使用令牌时查询串里会有密钥或访问令牌。平台明确返回 [40014 或 42001](https://developer.work.weixin.qq.com/document/path/90313) 时，刷新一次令牌后重试。网络异常或发送结果不明时不会自动重发。
- [应用文本消息](https://developer.work.weixin.qq.com/document/path/90236)最多 2048 个 UTF-8 字节。普通通知超长时按字符截短。审批原文加命令若超过上限，只提示回到 Ruddan 查看完整请求。即使 HTTP 请求成功，平台报告无效成员或未授权成员也按失败处理。平台受理不代表成员已读。

## 本地核对

在仓库根运行 `node --test --test-concurrency=1 packages/im-gateway/src/platforms/wecom.test.ts apps/server/test/im-wecom-card.test.ts`。用例使用合成 XML、临时主机和内存中的模拟企业微信出口，覆盖文字审批、模板卡片、权限、过期、隐私和重启去重。没有连接真实企业，仍需在部署环境核实回调可达性和应用权限。
