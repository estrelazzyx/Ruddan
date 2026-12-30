# 聊天机器人的公网回调

首次接入只做三件事。在执行主机保存机器人，把一个 HTTPS 地址交给平台，再用帮助命令验证收发。保存机器人、预览转发规则和切换设置都不会替你在平台上注册回调。

## 1. 选一个回调目标

在本机打开 **设置 → 聊天机器人**。添加一个机器人，只授权一名试用成员和一个测试会话，保存并启用。展开 **接入与记录**。已有收发记录时，再展开 **接入地址与命令**。

| 运行方式 | 平台填什么 | 部署反向代理的设备 |
| --- | --- | --- |
| 直接交给执行主机 | 在「公网 HTTPS 地址」填独立域名，如 `https://hooks.example.org`。复制「填到平台后台的回调地址」 | 执行主机。代理仅转发一个回调路径 |
| 执行主机关机后仍希望暂存派活 | 先用[收件机向导](receiver.md)完成检查和切换。看到「收件机已连接」后，复制「收件机回调地址」 | 常在线的收件机。另开一个仅限主机取件的 POST 路径 |

**不要把 `127.0.0.1`、设置页、配对链接、收件令牌或取件路径填到平台。** 直连的域名输入只在当前面板生成配置，不保存、不联网检测，不申请域名或证书。离开后可按原域名重新生成。只有一个模式接收回调，换机后须同步更新平台上的消息、按钮和命令地址。

## 2. 只转发一个机器人的完整路径

准备一个能从平台访问、有受信任证书的 HTTPS 域名。推荐 443 端口。域名和证书由你管理。使用 Caddy 时，可在本机展开「HTTPS 转发示例」复制当前绑定的站点配置。配置示例中的 `127.0.0.1` 指向反向代理所在机器，执行主机端口取自本次运行状态。

- [Caddy 默认转发大多数请求头](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。直连主机只接受回环 Host。务必保留示例的 `header_up Host 127.0.0.1:端口`。使用其他代理时也应在**这个精确路径内**设置相同的上游 Host。保留原有 Origin 校验，不要伪造或删除 Origin。
- [路径匹配](https://caddyserver.com/docs/caddyfile/matchers)不用通配符，不去掉前缀，不添加尾斜杠。保留原方法、查询串、签名头和正文原始字节。不要预先解析再序列化 JSON、XML 或表单。不要将失败请求重定向到登录页。
- 本机回调只接受 `POST /api/im/<绑定ID>`，企业微信同一路径另需 GET。平台永远不需要取件、主页、管理接口或 WebSocket。只允许收件机模式额外转发 `POST /api/im-receiver/<绑定ID>` 给受信主机，并保留 Authorization 与长轮询。
- [同一站点的多个 handle](https://caddyserver.com/docs/caddyfile/directives/handle)按匹配处理。同域名已有其他绑定时，只合并各自的匹配器和对应处理块，每个绑定另取匹配器名，最后仅保留一个兜底 404。不要覆盖已上线的站点。
- 避免记录签名、认证头、查询参数、消息内容或带凭据的 URL。转发到执行主机的上游端口发生变化时，请重新复制规则。

## 3. 平台登记与零启动检查

以下地址均指上一步生成的完整 HTTPS 回调。**保持执行主机在线**，先核对成员和会话白名单。使用非敏感测试会话，群成员可以看见回复。帮助命令只返回用法，不列任务也不启动智能体。

| 平台 | 在平台侧完成 | 首次试收 |
| --- | --- | --- |
| [飞书](feishu.md) | 选择开发者服务器接收模式。订阅 [im.message.receive_v1](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) 与 [card.action.trigger](https://open.feishu.cn/document/feishu-cards/card-callback-communication)。两处地址均需核对 | 私聊 `ruddan help`，群内先提及机器人 |
| [Telegram](telegram.md) | 用 [setWebhook](https://core.telegram.org/bots/api#setwebhook) 提交 URL、与本机 Secret Token 一致的 `secret_token`，订阅 `message` 和 `callback_query`。使用 443、80、88 或 8443 的 HTTPS | 私聊 `/ruddan help`。群内指定机器人时使用 `/ruddan@实际用户名 help`，本机也要配置用户名 |
| [钉钉](dingtalk.md) | 将企业内部机器人设为 [HTTP 接收模式](https://open.dingtalk.com/document/dingstart/robot-receive-message)，配置并发布。用卡片时另[注册卡片回调](https://open.dingtalk.com/document/development/register-card-callback-address) | 企业内成员发送 `ruddan help`，群内先提及机器人 |
| [企业微信](wecom.md) | [自建应用接收消息](https://developer.work.weixin.qq.com/document/path/90930)中配置 URL、Token 和 EncodingAESKey。保留 GET 验证和 POST 事件，核对可信出口 IP | 可见范围内成员在应用单聊发 `ruddan help` |
| [Slack](slack.md) | 分别设置 [Events API](https://docs.slack.dev/reference/events/url_verification/)、Interactivity 与 [Slash Commands](https://docs.slack.dev/interactivity/implementing-slash-commands/) 的 URL，给应用发送权限 | 已注册命令时发 `/ruddan help`。只配置消息事件时，在私聊发 `ruddan help` 或在频道提及机器人 |
| [Discord](discord.md) | 在 Interactions Endpoint URL 完成 [PING](https://docs.discord.com/developers/interactions/receiving-and-responding)，[注册](https://docs.discord.com/developers/interactions/application-commands) `ruddan` 聊天输入命令和不带选项的 `help` 子命令，授权机器人向频道发消息。使用收件机时可另注册 `cancel` 和必填的字符串选项 `ref` | 选择 `/ruddan help`，核对来自机器人的帮助回复 |

Slack 在讨论串内请先提及机器人，再发 `ruddan help`。斜杠命令仅带频道编号时会按频道主区处理。在 Telegram 群中使用[定向命令](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get)时，保留原话题并在命令后紧跟机器人的实际用户名，例如 `/ruddan@Ruddan_Test_Bot help`。

首次握手只用于平台核对 URL。收到帮助命令和平台受理出站回复是两项不同的证据。打开 **接入与记录**，查看当前配置的时间，再回原会话核对实际回复。保存新配置后只统计新版本的收发，旧记录仍留在历史中。确认通过后，再按需要用 `run` 执行真实任务或用 `status` 查询任务。

## 接入自检与故障排查

在执行主机打开 **设置 → 聊天机器人 → 接入与记录 → 接入自检与故障排查**，也可在设置里搜索“验签失败”或“接入自检”。配对设备没有这个管理入口。

1. **刷新本机记录**只读当前主机的数据。接收端仅在内存中保留每个绑定当前版本最近一次回调的分类和时间，15 分钟后不再显示。即使签名不对、会话不在名单或成员缺权，也能看到原因。没有回调时，先检查事件订阅、证书与代理转发。未到达此入口的请求没有本机证据。
2. **检查平台**会用已保存的凭据联系固定的官方接口，可能申请临时访问令牌。不会修改平台注册、发送消息或启动任务。仅限已保存且启用的机器人。换绑、暂停或删除会中止检查。
3. 在授权会话用允许派活的账号发送界面显示的帮助命令，再刷新本机记录。核对“帮助回复”时间和结果，回到原会话确认是否可见。帮助回复与请求逐条关联，别的通知成功不能替代它。格式错误也可能触发帮助。平台受理不能证明成员已读。
4. **复制排障摘要**仅含平台类型、结论、处理建议和时间。摘要不含真实地址、路径、密钥、成员 ID、原文或平台原始报错。不要直接转发整页截图、配置文件或代理日志。

| 平台 | 主动核对的内容 | 仍需人工确认 |
| --- | --- | --- |
| Telegram | [getMe](https://core.telegram.org/bots/api#getme) 核对身份和已填用户名，[getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) 检查登记地址、更新类型、积压和历史错误时间 | secret_token、群组收发及按钮回调 |
| Discord | [Get Current Application](https://docs.discord.com/developers/resources/application#get-current-application) 核对应用编号、公钥及可用的交互地址 | PING、命令注册、安装范围和频道权限 |
| Slack | [auth.test](https://docs.slack.dev/reference/methods/auth.test/) 核对令牌与机器人身份 | 事件、交互、命令三处 URL 与所需权限 |
| 飞书 | [自建应用令牌](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal) | 应用发布、事件和卡片订阅、加密配置 |
| 钉钉 | [企业内部应用令牌](https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app) | HTTP 消息接收、机器人编码、卡片模板路由 |
| 企业微信 | [应用访问凭证](https://developer.work.weixin.qq.com/document/path/91039) | 可信 IP、应用可见范围、GET 验证及消息推送 |

直连 Telegram、Discord 可在**公网 HTTPS 地址**输入域名。检查只作登记地址比较，不访问这个域名。留空只能核对路径。收件机模式使用保存的 HTTPS 地址。地址一致仍需实测收发。出现不符时请先核对原应用和绑定，避免改变仍在使用的回调。

收件机通过原连接返回入口状态，等下一轮轮询后再刷新。旧收件机仍可收发，但不提供入口拒绝原因。收件机独立发出的离线帮助不算主机帮助回执。两台机器均离线时，需要先查平台投递记录。审批不会在主机恢复后自动执行。

## 故障定位

| 看到的现象 | 下一步 |
| --- | --- |
| 地址保存失败或 HTTP 403 | 核对域名、证书和代理目标。直连时检查上游 Host 是否为当前回环地址和端口 |
| 404 或 405 | 核对绑定是否启用、路径是否完整、当前走直连还是收件机。企业微信保存 URL 需要 GET |
| 400 或 401 | 核对平台字段、系统时钟、签名头、原始请求体、查询参数。不要把实际凭据粘贴到日志或工单 |
| 握手成功，页面一直没有新收件 | 核对应用发布、事件类型、成员 ID、会话 ID 和命令形式。普通握手及白名单之外的消息不会写入任务 |
| 有收件，平台无受理记录 | 查最近出站记录、权限、发送凭据、网络和应用可信 IP。结果未知时先到原会话核对，避免重复通知 |
| 消息能发但按钮无效 | 核对交互地址、审批成员、通知隐私和有效期。任务已被处理或绑定已变化时，旧按钮会失效 |
| 收件机有响应，执行主机不在线 | 收件机回复只表示到达收件机。恢复后先在本机逐项核对，离线期间的审批不补执行 |

## 本机回归

开发者可在工程根运行 `node --test evals/providers/bots-https.mjs`。用例需要系统的 OpenSSL，在临时目录生成证书并立即清除文件，客户端只信任该测试证书。测试按页面生成的转发规则，在回环 HTTPS 中验证六平台的模拟消息及相应握手、重复投递和权限。它不启动 Caddy，不修改系统信任库，不使用真实平台账号，不能证明实际域名、租户权限或消息送达。
