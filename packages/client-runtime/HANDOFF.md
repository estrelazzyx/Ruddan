# @marina/client-runtime 交接说明

连接运行时（WP-10）。不依赖任何界面框架，Node 与浏览器都能用。线上形状与方法名以 `@marina/contracts`（v1）为准。

- 入口：`src/index.ts`。依赖：`@marina/contracts`（类型与几个常量）。测试另用 `ws` 在回环上起真实服务端（仓库里已有，不需要下载）。
- 验证：78 个测试通过；只查本包的 `tsc`（带全部语义检查）0 个报错；源码单文件最长 309 行。
- 已经有人在用：`apps/web/src/lib/live-transport.ts` 用的是 `createConnection`、`createSubscriptionEngine`、`PortError`、`WireTransport`。这次的改动只增不改，那几处的用法原样能跑。

## 怎么用

**连一个环境（最常用）**

```ts
import { createConnection, createWebSocketTransport, waitForHello } from '@marina/client-runtime';
import type { ServerHello } from '@marina/contracts';

let hello: ServerHello | null = null;
const connection = createConnection({
  dial: async () => {
    const transport = createWebSocketTransport('ws://127.0.0.1:47100/rpc');
    await transport.open();
    return transport;
  },
  // 握手：先等服务端的 hello，核对协议版本。连接断了或本方关闭，握手立刻结束。
  handshake: async (context) => { hello = await waitForHello(context); },
});
connection.onStatus((status) => { /* connecting | connected | reconnecting | closed */ });
connection.onNotification((notification) => { /* method 为 event、output、hello */ });
const threads = await connection.call('thread.list', { includeArchived: false });
```

**按线程订阅事件（断线续传）**：`createSubscriptionEngine({ port: connection })`，`engine.subscribe(threadId, handler)`。
事件按序号递增、每条只交付一次；重连后从游标之后补齐，缺的补上再按序交付。

**线程列表与待办的离线缓存**：`createDomainState({ port: connection })`，`threads()`、`inbox()` 离线也读得到，是最后一次拿到的快照。

**多个环境**：`createRuntime().add({ id, connection })`，`environment.state()` 是 `never | connecting | online | offline | closed`。一个环境离线不阻塞别的，也不报成“连接失败”。

**远程连接（从别的设备连回来）**：握手是三步，`remoteHandshake` 把它们串好了。

```ts
import { createConnection, createWebSocketTransport, remoteHandshake } from '@marina/client-runtime';
import type { ServerHello } from '@marina/contracts';

let hello: ServerHello | null = null;
const connection = createConnection({
  dial: async () => {
    const transport = createWebSocketTransport('https://mac.example.com/rpc');
    await transport.open();
    return transport;
  },
  // 每次重连都要换一张新票据：票据一次性、60 秒有效。
  handshake: async (context) => { hello = (await remoteHandshake(context, () => 换一张票据())).hello; },
});
```

三步是：等第一次 `hello`（这时还没有鉴权）→ `session.open { ticket }` 交出票据 → 等第二次 `hello`。
**以第二次 `hello` 为准**：它的 `sessionId` 与 `scopes` 是这条连接真正持有的。这是服务端内核在协同板第 25 节定下的做法。
换票据（读环境描述、校准时钟、`session.ticket`）需要长效令牌与设备私钥，属于调用方，见 `@marina/remote-auth` 的交接说明。
握手没通过之前连接不算连上；票据被拒或第二次 `hello` 不来，都算握手失败并进入退避。

## 保证什么（对应需求）

| 保证 | 做法 | 需求 |
| --- | --- | --- |
| 重连有节奏，不扎堆 | 同一时刻只有一个重试主体；封顶指数退避加全抖动 | FR-RMT-16 |
| 写操作绝不自动重发 | 断线时未完成的写调用以 `outcome_unknown` 失败，不排队、不重放 | FR-RMT-16 |
| 断线续传不丢不重 | 每个线程记住游标；按序号去重；跳号立刻补缺口；分页到 `hasMore: false` 才算追上 | FR-RMT-20 |
| 旧数据不顶掉新数据 | 快照带版本号，只接受不旧的；请求带代数，迟到的响应丢弃 | FR-RMT-16 |
| 列表不在本地推算 | 只用服务端的快照；收到「有变化」的信号就重拉 | FR-THR-03 |
| 「连不上」与「数据旧」分开说 | `health()` 是传输健康，`createFreshness()` 是数据新鲜度，两者独立 | FR-RMT-16 |

## 线上格式（契约 v1）

- 方法名默认值：`thread.subscribe`、`thread.history`、`thread.unsubscribe`、`thread.list`、`inbox.list`。调用方可以用 `names` 覆盖。
- 通知统一是 `{ method: 'event', params: { type, ... } }`，`params.type` 是 `thread.event`、`thread.changed`、`inbox.changed` 之一。`notificationType(notification, names)` 负责判别，也认旧写法（类型直接当方法名、不带 `type` 的线程事件）。
- `hello`、`output`、`terminal.frame`、`terminal.ended` 这几类通知原样经 `onNotification` 交出去，运行时不解释。原始终端输出不进事件流（§7.5）。
- RPC 错误转成 `PortError`：`code` 为 `remote`，`remoteCode` 是服务端的错误码，`data` 原样带出（例如 `confirmation_required` 的 `confirmToken`）。

## 错误码

| code | 含义 | 调用方该做什么 |
| --- | --- | --- |
| `offline` | 没有连接，调用根本没发出去 | 等重新连接后由用户决定是否重试 |
| `disconnected` | 读调用在收到结果前断开 | 可以重试 |
| `outcome_unknown` | 写调用在收到结果前断开 | 不要自动重发；先查实际结果 |
| `timeout` | 等响应超时 | 读可重试；写按 `outcome_unknown` 处理 |
| `remote` | 服务端返回错误 | 看 `remoteCode` 与 `data` |
| `protocol` | 服务端返回的数据不符合约定 | 当失败处理，不要猜 |
| `handshake` | 握手失败（hello 不合法、协议版本不一致、超时） | 给人看原因，不要带着未知版本往下走 |

## 关于「hello 早于监听器」

契约规定服务端连上就发 hello。`createWebSocketTransport` 会把第一个处理器登记之前到达的帧攒起来，在登记之后的下一次微任务交出，所以 hello 不会丢，调用方不必像 `apps/web/src/lib/websocket-wire.ts` 那样自己先接住 hello。`createConnection` 内部就是「登记帧处理器 → 同一个同步段里开始握手」。

## 没做的与已知限制

1. **远程握手的服务端那一半还没做好。** 客户端这一侧已经齐了（`remoteHandshake`），形状与服务端内核定的一致（`session.open` 已进契约，鉴权级别 bootstrap）。内核在协同板第 25 节说服务端的远程监听、握手限额与存储“接下来做”；做好之前远程连接会得到 `not_implemented`。本机连接不受影响。
2. **游标与快照只存在内存里。** `CursorStore` 是注入的接口，默认实现是内存版；要跨进程重启续传，需要调用方给一个落盘的实现（服务端按游标重放，所以只是把每个线程的 `lastSeq` 存下来）。
3. **不会自己监听网络变化。** 浏览器或系统恢复联网后，调用方调 `connection.connectNow()` 可以不等退避立刻重连。
4. **`output` 通知不解码。** 它是 base64 的原始字节，由界面或 CLI 自己解；运行时只保证原样、按到达顺序交出。
5. **多环境运行时不合并各环境的列表。** 它只管每个环境的连接与状态；跨环境的线程列表由调用方按 `environmentId` 拼起来。

## 给服务端内核

本机连接不需要内核做任何事。远程握手的约定已经对齐（协同板第 25 节），客户端按它实现并有测试：

1. `session.open`，参数 `{ ticket }`，返回 `{ session }`；失败是 RPC 错误，鉴权包的错误码原样透出。
2. 交接通过之后服务端紧接着再发一次 `hello`，客户端等的就是这一次。**它必须在 `session.open` 的响应之前或之后都能到**：客户端在发请求之前就把监听挂好了。
3. 第二次 `hello` 不发的话，客户端 5 秒后判握手失败并重连，不会带着未鉴权的连接往下走。
