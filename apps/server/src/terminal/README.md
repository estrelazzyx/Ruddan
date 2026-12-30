# terminal/ — 服务端的终端模块（A7）

管理用户终端，给所有终端会话记账，回答“现在前台是谁”“开了哪些端口”（FR-TRM-01、03、05、06、07）。
伪终端本身不在这里，在 `packages/terminal-host` 的宿主进程里；这个模块只持有记录、订阅和滚屏。

| 文件 | 内容 |
| --- | --- |
| `src/terminal/service.ts` | `TerminalService`：对外的一切。用户终端的开、关、写、改大小、读滚屏；所有会话的记账、对账、前台、端口 |
| `src/terminal/store.ts` | `TerminalStore`：会话记录表 `terminal_sessions`（`node:sqlite`，模块自己的迁移） |
| `src/terminal/foreground.ts` | 前台分类：一个采到的进程组算 shell、算智能体、还是别的 |
| `src/terminal/ports.ts` | 端口发现：进程树（`ps`）∩ 监听套接字（`lsof`） |
| `src/terminal/scrollback.ts` | 用户终端的滚屏：只在内存里，有上限，进程结束就清空 |
| `src/terminal/types.ts` | 对外的类型 |
| `src/terminal/testing/` | 假宿主、装配工具、被驱动的假智能体、测试用的“主进程” |

## 两种终端，分开存、分开读（FR-TRM-03）

| | 智能体终端 | 用户终端 |
| --- | --- | --- |
| 谁建的 | 宿主版 PTY 驱动（`createHostPtyAdapter`） | 这里（`service.open`） |
| 名字 | `agent:<线程 id>`，一个线程一个 | `us_<随机>`，一个线程可以开多个 |
| 怎么到这里登记 | 驱动每接上一个会话调 `onSession`，这里 `service.track(info)` | `open` 的返回值就是记录 |
| 输出存在哪 | 线程自己的输出缓冲（`orchestrator.output`，内核的） | 这里的滚屏 |
| 输入从哪走 | 线程自己的入口（`thread.send` / `terminal.input`） | `service.write` |
| 记录读取 | `listForThread(threadId).agent` | `listForThread(threadId).users` |

数据库里有一条部分唯一索引：一个线程同时只能有一个活着的智能体终端。

## 接线

`app.ts` 使用 `terminalRuntime` 按需连接独立宿主。首次调用时先通过 `sync()` 恢复已有会话，服务关闭时只断开宿主连接。默认智能体 PTY 与用户终端共用宿主连接。SessionRunner 持有智能体会话，TerminalService 跟踪进程与终端状态。

`terminal/rpc.ts` 处理创建、列表、写入、尺寸、前台采样、端口和结束请求。客户端以 `terminal.snapshot` 的 `terminalId` 和 `watch: true` 建立单会话订阅，`terminal.detach` 解除订阅。连接断开自动释放。输入输出和线程消息隔离，`terminal.frame` 带前台状态，`terminal.ended` 通知视图退出。

## 对外的接口

| 方法 | 做什么 |
| --- | --- |
| `open({ threadId, cwd, cols?, rows? })` | 在线程的工作目录里开一个用户终端，默认起登录 shell |
| `closeTerminal(id)` | 关掉它，等宿主报来退出才返回（最多 3 秒） |
| `write(id, data)` / `resize(id, cols, rows)` | 往用户终端里写、改大小。对智能体终端抛错，不代劳 |
| `snapshot(id, maxBytes?)` | 用户终端当前的滚屏（base64、帧序号、是否被截过） |
| `foreground(id)` | 向宿主重新采一次样再判断：`shell` / `agent` / `other` / `unknown` |
| `ports(id)` | 这个终端的进程树里在监听的 TCP 端口；查不了时带上原因 |
| `listForThread(threadId)` | 一个线程名下的终端，智能体的和用户的分开给 |
| `get(id)` | 一条记录 |
| `sync()` | 和宿主对账，返回 `{ live, exited, lost }` |
| `track(info)` | 驱动接上一个会话之后调 |
| `forget(id)` | 忘掉一个已经结束的终端 |
| `onFrame(listener)` | 有终端输出时调用。帧带着前台样本，用户终端和智能体终端都转 |
| `onEnded(listener)` | 有终端结束时调用，带上最终的记录 |

几条规矩：

- **不编造**。记录上写着活着、宿主里却已经没有了的会话记成 `lost`，退出码留空（DP-10）。
- **前台分类不认厂商**。判断“用户终端里现在前台是不是一个智能体”用的是调用方给的程序名单（`agentPrograms`），
  这里没有内置任何智能体的名字（DP-3）。名单应该来自登记过的提供方实例。样本超过 1 秒不再拿来下结论。
- **用户终端的环境是干净的一份**。默认 `$SHELL -l`，只带 `HOME`、`USER`、`LANG`、`PATH`（`/usr/bin:/bin:/usr/sbin:/sbin`）、`TERM`，不继承服务进程的环境（FR-PRV-03）。
- **端口发现查不了就说查不了**。`ps` 或 `lsof` 不在时返回 `unavailable` 原因，不拿空清单冒充“没有端口”。

## 默认智能体的恢复流程

服务启动时先作废上次未确认的副作用。检测到宿主套接字后，在开放 RPC 前对账并用 attach 订阅存活的智能体会话。只接回线程标识匹配、未归档的默认 PTY 线程。恢复跳过工作区安装与命令执行。订阅期间到达的新帧排在历史帧之后，退出信号最后交付。

用户主动发起新会话时才使用 ensure，子进程继承白名单环境和线程显式配置。主服务关闭时仅断开宿主连接，归档仍结束智能体。注入的驱动和结构化驱动保留各自的生命周期。

## 哪些核实过，哪些没有

- 记账、对账、前台分类、滚屏、端口解析：用假宿主测的（56 项里的绝大多数）。
- 端口发现在这台机器上真的查过一次（起一个只监听回环端口的子进程，查得到，且不混进别的进程的端口）。
- **主进程被 `SIGKILL`** 之后智能体终端和用户终端都还在，重启后接回同一个进程、画面补回来：`reconnect.integration.test.ts`，走的是真实的 `createApp`、真实的宿主进程、真实的伪终端。
- 没有在 Linux 上跑过；`lsof` 的输出形状在这台 macOS 上核对过，Linux 上的 `-iTCP -sTCP:LISTEN` 写法没有核对。
- “用 Node 直接跑的命令行”（比如 `node xxx.js` 起的智能体）进程名是 `node`，按程序名单对不上，前台会被判成 `other`。
- 用户终端的 RPC 与帧订阅复用本机和远程连接。真实远程设备端到端操作尚未验证。
