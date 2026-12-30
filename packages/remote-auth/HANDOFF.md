# @marina/remote-auth 交接（WP-3 鉴权与配对）

状态：**已完成，并已对齐契约 v1（协同板第 15 节）**。72 个测试通过；只查本包的类型检查（带全部语义检查）0 个报错；源码单文件最长 700 行。
由「远程接管」负责人在主线程实现。原定的两个子智能体（B1a、B1b）因模型服务额度耗尽未能运行，没有留下文件。

## 公开 API

| 导出 | 用途 |
| --- | --- |
| `createNodeAuthService({ store, ticketKey, now? })` | **服务端用这个。** 用 Node 内置的密码学实现组装好的鉴权服务 |
| `generateTicketKey()` | 生成票据密钥（32 字节，base64url）。放系统凭据库或权限收紧的文件 |
| `createAuthService(options)` | 自己注入密码学实现时用 |
| `createMemoryStore()` / `AuthStore` | 内存存储（测试用）；持久化存储的接口 |
| `deviceView(record)` / `sessionView(record)` | 存储记录转契约的线上视图。服务自己交付结果时已经转过，这两个给内核直接读存储时用 |
| `generateDeviceKeyPair()` / `createProof()` | **客户端用这两个。** 生成设备证明密钥、对挑战签名 |
| `buildPairingLink()` / `pairingCodeFromLink()` / `transportFactsFor()` | 配对链接（配对码只放在片段里）、从地址推断通道事实 |
| `requireScopes(session, need, threadId?)` | 逐方法校验作用域。直接接受 `redeemTicket` 返回的会话 |
| `ROLE_PRESETS` / `roleScopes()` / `LOCAL_AUTH_SCOPES` / `MANAGEMENT_SCOPES` | 角色预设与作用域常量（取自契约） |
| `AuthError`（带 `code`） | 所有失败都抛它；`message` 里永远不含秘密。`code` 可以原样当 RPC 错误码 |

**所有对外结果都是契约的线上视图**（`DeviceInfo`、`SessionInfo`、`PairingGrantView`、`RedeemResultView`、`TicketGrantView`、`GuestGrantView`），从构造上不含哈希与设备公钥。内核把返回值直接当 RPC 结果发出去即可，不需要挑字段。

## 契约方法 → 本包调用

| 契约方法（鉴权级别） | 调用 | 说明 |
| --- | --- | --- |
| `env.pair.create`（session，要 `session:manage`） | `createPairingCode({ issuer, scopes?, role?, requireApproval?, baseUrl? })` | 给了 `baseUrl` 结果里才有 `url`；配对码只在链接的片段里 |
| `env.pair.redeem`（bootstrap） | `redeemPairingCode({ code, device, facts, source })` | **`source` 一定传**（远端地址或连接标识），否则不记失败次数 |
| `env.pair.claim`（bootstrap） | `claimApprovedDevice({ pendingToken, facts })` | 待审批的设备被批准之后换取正式令牌 |
| `session.ticket`（bootstrap） | `issueTicket({ token, facts, proof })` | 设备会话必须带 `proof`；令牌放请求体，不进 URL |
| （`session.open`，bootstrap） | 内核调 `redeemTicket({ ticket, facts })` | 得到这条长连接对应的会话；之后服务端再发一次 hello |
| `session.list`（session） | `listDevices()` 与 `listSessions()` | 结果是 `{ devices, sessions }` |
| `session.revoke` / `session.revokeDevice` / `session.revokeAll` | `revokeSession(id)` / `revokeDevice(id)` / `revokeAll()` | |
| `session.updateDevice`（session） | `setDeviceScopes({ deviceId, scopes?, role?, by })` | 只能在配对时授予的范围内调整 |
| `session.approveDevice` / `session.rejectDevice` | `approveDevice({ deviceId, by })` / `rejectDevice({ deviceId, by })` | |
| `session.narrow`（session） | `narrowSession({ sessionId, scopes, by })` | 自己收窄自己，或持有 `session:manage` 的一方 |
| `guest.create` / `guest.close`（要 `guest:create`） | `createGuestLink({ threadId, by, ttlMs? })` / `closeGuestLink(id)` | |
| 每次调用之前 | `isSessionValid(sessionId)`，再 `requireScopes(session, METHOD_META[方法].scopes, threadId)` | 线程类方法必须把 `threadId` 传进去，访客链接的单线程限制靠它生效 |

`issuer` 与 `by`：本机回环连接传 `{ kind: 'local' }`；远程连接传 `{ kind: 'session', sessionId }`，本包会校验它持有相应的作用域。

## 覆盖的需求

FR-RMT-04、05、06、07、09、10、12、18、19；FR-SEC-03、07。每条都有以编号命名的测试。

## 服务端怎么接线

对应服务端内核负责人确认的四点与三条补充（协同板第 14 节）。

1. **组装**：`createNodeAuthService({ store, ticketKey })`。`store` 实现见下文；票据密钥重启后要保持不变，否则已签发的票据全部作废（这无害，客户端会重新换票）。
2. **本机连接**：保持现状（回环连接持有契约的 `LOCAL_CONNECTION_SCOPES`）。涉及配对管理时以 `issuer: { kind: 'local' }` 调用。
3. **远程握手**：未鉴权的远程连接只能调白名单里的方法（`env.describe`、`env.pair.redeem`、`session.ticket`、`env.pair.claim`），其余一律 `unauthorized`。
4. **建立长连接**：客户端调 `session.open` 交出票据，服务端在它的处理函数里 `redeemTicket({ ticket, facts })` 得到 `SessionInfo`，把连接记到这个 `session.id` 名下，紧接着再发一次 `hello`。`facts` 由套接字得到：`{ loopback, tls }`。
5. **每次调用两层核对**：先 `isSessionValid(sessionId)`（同步，不看通道），再 `requireScopes(session, 该方法所需作用域, threadId)`。
6. **吊销两层**：`onRevocation(listener)` 收到 `{ type: 'session', sessionId, reason }` 就关闭对应连接，收到 `{ type: 'all' }` 关闭全部远程连接；加上第 5 步的逐次核对，被吊销的会话调不动任何方法。`reason: 'scopes_changed'` 表示作用域变了，断开让客户端带着新作用域重连。关闭时用契约的 `CLOSE_CODES`。
7. **防暴力尝试**：同一个 `source` 在 10 分钟内失败 10 次后，兑换一律返回 `too_many_attempts`，连正确的配对码也不比对；窗口过后自动恢复。阈值可以用 `attemptLimit`、`attemptWindowMs` 调整。

握手帧必须在 10 秒内到达、握手前单帧上限 16 KiB、待握手连接全局最多 32 条，这三条属于传输层，由内核实现。

## 票据交接

需求文档 §8.4 写的是「用短时票据建立 WebSocket」。这一步已由服务端内核定下并进了契约（协同板第 25 节）：

- 方法是 `session.open`，鉴权级别 bootstrap，参数 `{ ticket }`（票据只在请求帧里，不进 URL 与日志，FR-RMT-07），返回 `{ session: SessionInfo }`。
- 票据一次性；失败是 RPC 错误，本包的错误码原样透出，连接保持未鉴权。
- 交接通过之后服务端紧接着再发一次 `hello`（`sessionId` 与 `scopes` 是这条连接真正持有的），客户端以它为准。
- 客户端（`@marina/client-runtime` 的 `remoteHandshake`）已按这个流程实现并有测试。本包只管 `redeemTicket`：内核在 `session.open` 的处理函数里调它，把连接记到返回的会话名下。

## 客户端流程

1. 扫描配对链接，`pairingCodeFromLink(link)` 取出配对码。
2. `generateDeviceKeyPair()` 生成密钥对。私钥只留在设备上（系统凭据库）。
3. 调 `env.pair.redeem`，保存返回的 `token`（只出现这一次）。要审批的设备拿到的是 `pendingToken`，被批准后调 `env.pair.claim`。
4. 每次建立长连接：先读环境描述、校准时钟偏差（`EnvDescriptor.now`），然后生成随机 `nonce`，`createProof(privateKey, { sessionId, nonce, issuedAt })`，调 `session.ticket` 换票据，再调 `session.open` 把票据交给服务端，等第二次 `hello`。票据一次性、60 秒有效，每次重连都要重做一遍换票据之后的步骤。
5. 服务端吊销会话时连接会被关闭（关闭码 4003），客户端应清掉本地令牌并提示重新配对。

## 存储接口

`AuthStore` 全部是同步方法，写是整条覆盖，`list*` 返回快照。建议用 `db.ensureSchema('auth', [...])` 建 5 张表：`devices`、`sessions`、`pairing_codes`、`tickets`、`proof_nonces`，并在 `sessions.token_hash`、`pairing_codes.code_hash` 上建索引。本包不带 SQLite 实现，按协同板约定交给服务端注入。

**`AuthStore` 返回的是内部记录**（含 `tokenHash`、`pendingTokenHash`、`codeHash`、`publicKey`）。内核不要把它们直接当 RPC 结果发出去；要发就用服务方法的返回值，或 `deviceView` / `sessionView`。

## 约定与取舍

- 配对码是 10 位、字母表 32 个字符（无 I、L、O、U），约 50 位随机；手输容错：大小写、连字符、空格都忽略，O 当 0，I 与 L 当 1。
- 作用域规则：配对时授予的范围是上限，之后设备与会话都只能在范围内调整；要放大只能重新配对。管理类作用域（`session:manage`、`guest:create`）与 `settings:write`、`relay:configure` 不在角色预设里，要的话在配对时显式授予。
- 设备会话闲置 30 天须重新配对，每次活动顺延；访客链接的到期时间不顺延。
- 时钟读数不是有限数时直接报错，避免所有过期判断都判成「没过期」。
- `AuthScope` 现在就是契约的 `Scope`；`PairingGrant` 等旧名是契约视图类型的别名，保留它们只是为了不改已有引用。

## 还缺什么

- 客户端私钥与令牌的保管（系统凭据库）不在本包。
- 没有 SQLite 存储与传输层（握手超时、帧大小上限、待握手连接数上限）。
- 设备证明用的随机数由客户端生成（防重放靠服务端记录已用过的随机数加 60 秒有效期），不是服务端下发的挑战。
