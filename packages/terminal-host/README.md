# terminal-host/ — 终端宿主（A7）

伪终端宿主独立于服务端主进程（FR-TRM-03、06、07）。主进程通过 Unix 套接字或 Windows 本机命名管道连接宿主。主进程升级或崩溃之后，新的主进程接回原来的终端。

在 Linux 注册为用户服务后，启动器仅为服务进程设置 `MARINA_SYSTEMD_USER=1`。[宿主启动逻辑](src/host-launch.ts)用 [systemd-run 的用户作用域](https://manpages.debian.org/bookworm/systemd/systemd-run.1.en.html)单独管理宿主和终端。这样重启服务仍可正常清理服务所属的进程，现有终端继续运行。退出用户会话、系统关机和终端宿主自身崩溃不在此保证内。

```
┌──────────── 主进程（会重启） ────────────┐            ┌──────── 宿主进程（脱离主进程，活得更久）────────┐
│ 内核 ── createHostPtyAdapter ─┐           │            │  TerminalHost                                 │
│ TerminalService ──────────────┴─ 客户端 ──┼─ 套接字 ──→ │    node-pty ── 智能体终端  agent:<线程 id>     │
└───────────────────────────────────────────┘ 0600       │    node-pty ── 用户终端    us_<随机>           │
                                              + 令牌互证   │    前台进程组采样（ps）    输出缓冲（环形）     │
                                                         └───────────────────────────────────────────────┘
```

| 文件 | 内容 |
| --- | --- |
| `src/protocol.ts` | 线协议：帧的类型、编解码、协议版本协商、令牌答卷。只有纯函数 |
| `src/host.ts` | `TerminalHost`：会话、订阅、帧序号与回执、输出缓冲、退出记录。不碰套接字 |
| `src/host-server.ts` | 把宿主接到一个 Unix 套接字上（0600，一行一帧 JSON） |
| `src/host-main.ts` | 宿主进程的入口。由主进程拉起，也可以手动运行 |
| `src/client.ts` | 主进程这一侧：握手、请求、把帧分给订阅；`ensureTerminalHost` 负责拉起宿主 |
| `src/host-pty-adapter.ts` | 宿主版 PTY 驱动 `createHostPtyAdapter`，对外就是一个 `ProviderAdapter` |
| `src/pty-backend.ts` | 伪终端后端的接口和 node-pty 实现。换原生宿主时换的就是这一层 |
| `src/foreground.ts` | 前台进程组采样：macOS 用 `ps -o tpgid=`，Linux 读 `/proc` |
| `src/paths.ts` | 套接字、令牌、进程号、日志四个文件的位置 |
| `src/testing/` | 假的后端、假的采样、测试用的连接。`fake-agent.mjs` 是被驱动的假智能体 |

## 怎么用

```ts
import { connectTerminalHost, createHostPtyAdapter, ensureTerminalHost, terminalHostPaths } from '@marina/terminal-host';

const paths = terminalHostPaths(dataDir);
// 连得上就用现成的宿主，连不上就拉起一个再连。
const host = await ensureTerminalHost({ paths });

// 登记成 'pty'，整体替换原来起在主进程里的那个驱动。
const adapter = createHostPtyAdapter({
  host,
  // 每接上一个会话调一次（新建的和接回的都算）。服务端的终端模块用它记账。
  onSession: (session) => { /* apps/server/src/terminal 的 TerminalService.track(session) */ },
});
```

用户终端不经过驱动，用客户端直接开：`host.open({ id, kind: 'user', threadId, command, cwd, env, cols, rows }, { onFrame })`。

重启之后：`connectTerminalHost({ paths })` → `host.list()` 看到原来那些会话 → 再调一次 `createHostPtyAdapter`，线程下次收到输入时驱动自己接回去。
端到端的写法见 `apps/server/src/terminal/testing/main-process.ts` 和 `reconnect.integration.test.ts`。

正常关闭服务时**不要**调 `runner.killAll()`，也**不要**关宿主：只断开连接（`host.close()`），终端留给下一次启动。
真要连终端一起关（卸载、用户明确要求）才调 `host.shutdown()`。

## 会话是怎么命名的

- 智能体终端固定叫 `agent:<线程 id>`。线程 id 不变，主进程重启后照样找得到。
- 用户终端是 `us_<12 位随机十六进制>`，由服务端的终端模块生成。
- 同一时间一个名字只能有一个活着的会话（`open` 重名直接失败；`ensure` 接上去）。

## 线协议

一行一帧 JSON，UTF-8，换行分隔，单帧上限 2 MiB。协议版本在握手时协商（DP-14）：没有交集就明确拒绝，并各自报出支持的范围。

1. 主进程出题，双方各自用令牌对题做 HMAC 答卷；谁答错谁断开。**令牌本身不上线，也不进命令行参数。**
2. 请求带编号，应答按编号对上；通知不带。不认识的请求明确回绝，不认识的通知忽略。
3. 订阅一个会话（`open` / `ensure` / `attach`）拿到一个订阅号，之后的输出帧按订阅号送过来。
4. 每个会话的输出帧有单调递增的 `seq`，每帧带当时采到的前台进程组（FR-TRM-06）。
5. 主进程每记下一帧就回执一次（`ack`）。之后从哪里补发，看是哪一种接回：

   | 接回的方式 | 从哪里补发 | 用在什么时候 |
   | --- | --- | --- |
   | `ensure(..., 'acked')`（默认） | 上次回执之后 | 同一个主进程里断了再连，不重复也不遗漏 |
   | `ensure(..., 'buffered')` | 宿主还留着的头一帧 | 刚起来的主进程，手里的画面是空的 |
   | `attach(id, fromSeq)` | 调用方给的游标之后 | 用户终端的滚屏从头补（`fromSeq = 0`） |

6. 会话退出时，所有连着的订阅都会收到 `exit`，连没订阅它的连接也收得到（`onSessionExit`）。退出记录留 10 分钟，给重启后的对账用。
7. 输出缓冲是环形的：智能体终端 1 MiB，用户终端 256 KiB。想补的那一段被挤掉时，应答里的 `dropped` 说明丢了几帧，不悄悄跳过。

## 与安全有关的几件事

- Unix 套接字和令牌文件都是 0600，默认放在数据目录里。数据目录太深时，新宿主把套接字放到 `/tmp/marina-term-用户编号`，要求目录由当前用户独占。文件名由数据目录的摘要算出。切换桌面、命令行和用户服务时，即使运行时目录改变也能接回。升级时仍识别原运行时目录中的旧套接字。令牌始终留在数据目录。
- 会话的环境变量由主进程逐个给出，**宿主自己的环境不并进去**（FR-PRV-03）：服务进程里的凭据不会经宿主漏给智能体。宿主进程本身只拿到 `PATH`、`HOME`、`LANG` 这一小份。
- 日志只有启动和退出各一行，会话的内容一律不写。
- 拉起宿主用的是 `process.execPath`，不是 `node`：不依赖系统里有没有 Node。

## 宿主的寿命

- 没有主进程连着、也没有活着的会话，持续 12 小时才自己退出（`--idle-exit-ms` 可改）。有活着的会话就一直等着，等主进程回来接。
- 收到 `SIGTERM`、`SIGINT` 或 `shutdown` 请求：结束所有会话，最多等 1.5 秒让退出通知送达，摘掉套接字和进程号文件，退出。

## 哪些核实过，哪些没有

**在这台机器上用真实的伪终端、真实的宿主进程测过（macOS 24，arm64）**：

- 宿主被拉起、握手、令牌不对被拒、第二个宿主起不来、同一个数据目录复用现成的宿主。
- 主进程断开再连，接回的是同一个进程（进程号不变），没回执的帧补回来，回执过的不重复。
- **主进程被 `SIGKILL`** 之后，智能体终端和用户终端都还在宿主里跑；新的主进程接回同一个进程，崩溃前画过的内容补回来（`apps/server/src/terminal/reconnect.integration.test.ts`）。
- 真实伪终端里的前台进程组采样：`ps -o tpgid=` 在伪终端里查得到；两个会话的环境变量互不串。

**没有测过的**：

- Linux。前台采样（读 `/proc/<pid>/stat` 第 7 个字段）和端口发现（`lsof`）写了但没有在 Linux 上跑过。
- Windows（FR-TRM-08 是独立的工作项，没有做）。
- 远程环境上的终端（FR-TRM-04）：这里的传输是本机套接字，远程要另接传输层。
- 换成原生宿主：接口留出来了（`PtyBackend`、`ForegroundProbe`），但只有 node-pty 这一个实现。

## 跑测试

```sh
node --test "packages/terminal-host/src/*.test.ts"
node --test "apps/server/src/terminal/*.test.ts"
```

包里 96 项，服务端模块 56 项。其中真正起宿主进程、起伪终端的那几项各要几百毫秒。
