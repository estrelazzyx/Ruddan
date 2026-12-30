# @marina/notify-webpush 交接（WP-10 Web Push）

[主机推送实现](../../apps/server/src/notifications/push.ts)已接入此包。用户主机通过浏览器推送服务发送加密提醒，无需 Ruddan 云服务。实际配置步骤见[查看通知与开启提醒](../../README.md#查看通知与开启提醒)。

## 订阅生命周期

| 已实现的接口 | 谁可以用 | 作用 |
| --- | --- | --- |
| `push.configure` | 本机连接 | 用 `subject` 启用或更新联络地址，支持 `mailto:` 或 HTTPS。首次启用生成 VAPID 密钥对。更新地址沿用原密钥，传 `null` 会停用并移除全部订阅。 |
| `push.status` | 本机或有读写权限的配对设备 | 取 VAPID 公钥，传可选的 `id` 查询当前会话的登记状态。只有本机返回联络地址、订阅数和待清理凭据数。 |
| `push.subscribe` | 同上 | 上报 `endpoint`、`keys`、`applicationServerKey` 和可选的 `expiresAt`。返回 `id` 和 `created`。同一会话重复登记相同地址复用原记录，每台主机最多 32 个订阅。 |
| `push.unsubscribe` | 同上 | 用 `id` 取消当前会话的订阅。设备吊销时服务端同步移除其订阅。 |

[浏览器端](../../apps/web/src/features/notifications/push.ts)在用户点击订阅时申请许可，注册 `/marina-sw.js` 并使用主机公钥订阅。主机公钥变化后会更换浏览器订阅。浏览器管理订阅凭据，应用只在站点存储中记主机发放的随机编号。登记失败会撤销本次新建的浏览器订阅。保存编号失败时还会尝试移除本次新建的服务端记录。退订先通知主机，然后清除本地编号并取消浏览器订阅。

访客和只读设备不能订阅。远程订阅绑定具有 `thread:read` 和 `thread:write` 的有效设备会话。关闭远程访问会暂停发往远程设备的推送。过期、被吊销或失去读写权限的会话不能继续接收新推送。

## 存储与清理

- [系统凭据库](../../apps/server/src/notifications/vault.ts)保存 VAPID 密钥对、订阅地址和订阅密钥。目前主机支持 macOS 钥匙串与 Linux Secret Service。保存时通过标准输入传递并回读核对。凭据库不可用时操作失败，不回退到明文文件。
- SQLite 的 `push_host` 记录公钥、联络地址和凭据编号。`push_subscriptions` 记录订阅编号、会话、地址指纹、过期时间、起始修订号和重试时间。`push_receipts` 按订阅和通知修订号保存推送服务已接受的记录。
- 停用、撤销或退订会先移除有效记录。若凭据库锁定，`push_cleanup` 留下待删除的随机编号，主机稍后重试。停用后再次开启将生成新密钥，各浏览器需重新订阅。已经交给外部推送服务的请求无法撤回。

## 发送与重试

`PushDelivery` 实现通知引擎的 `Sink`，对每个订阅分别筛选并调用 `createWebPushSender`。新登记的浏览器仅接收登记后的消息。读取凭据后再次检查主机配置、设备授权、网络访问、通知开关、免打扰、隐私模式和未读状态。部分设备提交失败时，仅重试尚未成功的设备。启动时及之后每 10 秒执行核对，默认回看 24 小时。

| 发送结果 | 主机处理 |
| --- | --- |
| `ok`（2xx） | 记录该订阅已成功提交的修订号。此结果不能证明手机已展示横幅。 |
| `gone`（404、410）或 `invalid` | 删除失效订阅，安排清理凭据。 |
| `rate_limited`（429） | 至少等待 20 秒，并遵守更长的 `Retry-After`。取不到有效值时等待 60 秒。 |
| `rejected`（400、401、403、413） | 等待 5 分钟再试。反复失败时检查联络地址和订阅配置。 |
| `unavailable` 或 `network` | 至少等待 15 秒，再由接下来的合并窗口或定期核对触发重试。 |

主机只接受 `allowedEndpoint` 列出的 Google FCM、Mozilla、Apple 和 Windows 推送域名下的 HTTPS 地址。发送时拒绝重定向，主机请求超时为 9 秒。联络地址随 VAPID 请求提交给浏览器推送服务。不要把订阅地址、令牌或私钥写进日志、错误文本或诊断包。

## 内容与点击行为

- 使用 `serializeMessage(message, null)`，不附加外部链接。默认载荷上限 4078 字节，超限退为通用内容。隐私模式不携带线程标题、项目名及跳转目标。主题头仅包含类别。默认消息存留时间为 24 小时。
- 审批和提问使用 `high`，就绪和失败使用 `normal`，额度用尽使用 `low`。
- [Service Worker](../../apps/web/offline-worker.js)根据已知类别、数量和目标标识构造站内路由。普通单条消息打开待办、审查或线程。隐私消息与合并消息打开通知记录。不会按载荷中的任意网址跳转。
- 包内的 `createWebPushSink`、`createMemorySubscriptionStore` 和 `defaultLinkFor` 可用于独立集成和测试。Ruddan 主机的持久化、逐设备回执及会话撤销由服务端实现。

## 验证范围

本包用 Node.js 加密、WebCrypto 模拟接收端解密，并核对 VAPID 签名、声明、请求头、超时与不同响应。测试覆盖中文、表情、载荷边界及私钥前导零。联调测试另见[服务端通知](../../apps/server/test/notifications.test.ts)、[后台脚本](../../apps/server/test/push-worker.test.ts)与[浏览器订阅](../../apps/web/src/features/notifications/push.test.ts)。

推送测试使用模拟推送服务、临时密钥和模拟凭据库。尚未验证真实系统凭据库、浏览器推送服务的端到端投递及配对手机的接收延迟。现有互通测试也未使用 RFC 8291 官方测试向量。
