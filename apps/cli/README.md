# Ruddan 命令行

推荐使用 `ruddan`。已有脚本可以继续使用 `marina`，它们共用同一环境簿和安装目录。工作区的包名仍为 `@marina/cli`。

和界面调**同一组方法**（DP-1、DP-11）。人看一段文字，脚本与智能体加 `--json` 拿统一回执（FR-OPS-08）。

## 用法

```
ruddan <命令> [参数…]          命令词写在前，参数写在后（每条命令都认的参数写在前面也行）
ruddan help <命令>             ruddan <命令> --help 一样
ruddan <命令> --json           只输出一行 JSON
```

| 命令 | 做什么 |
| --- | --- |
| `pair create [--role] [--scope]… [--approval] [--base-url]` | 在这个环境上生成配对码（10 分钟有效） |
| `pair redeem <配对码或链接> --url <地址> [--name] [--wait]` | 把这台设备配对到一个环境 |
| `pair claim --url <地址> [--wait]` | 等审批的配对：被批准之后换正式凭据 |
| `pair approve / reject <设备>` | 批准或拒绝一台在等审批的新设备 |
| `pair list` / `pair revoke <设备|会话|all>` | 看已配对的设备；吊销 |
| `env list / add / probe / use / rm / status` | 这台设备记得的环境与路由 |
| `thread list [--all] [--limit]` / `thread get <线程>` | 线程（只读） |
| `thread board [--archived]` | 查看当前环境的对话看板、父子关系和版本 |
| `thread move <线程> <列> [--before 另一线程]` | 调整卡片排列。`todo`、`doing`、`review` 可跨列，`ready` 与 `merged` 只能列内排序，`auto` 恢复自动排列 |
| `delegate list <线程> [--messages]` | 查看直属任务、尝试编号和结果。可显式读取最近 100 条协作消息 |
| `delegate create <线程> <说明> --agent <智能体>` | 使用主机上的智能体执行受监督的任务 |
| `delegate message <线程> <任务> <正文> --attempt <序号>` | 在父子对话间发送留言 |
| `delegate stop\|retry\|reset <父线程> <任务> --attempt <序号>` | 停止、人工重试或复位熔断，三种操作分别执行 |
| `delegate confirm-running\|confirm-stopped` | 由人核实未知状态。确认退出还需要实际退出码 |
| `inbox list [--kind 类型]…` | 等你处理的事（只读） |
| `checkpoint list <线程>` | 查看已保存的检查点、待补存的回合和中断的回滚 |
| `checkpoint retry <线程> --turn 回合编号 [--idempotency-key 键]` | 补存指定回合，成功后继续处理队列 |
| `workspace install-info <线程>` | 在本机核对项目、目录、完整安装参数、许可与版本 |
| `workspace approve-install <线程> --expected-version 版本` | 批准核对过的项目安装命令 |
| `workspace revoke-install <线程> --expected-version 版本` | 撤销核对过的项目安装许可 |
| `rpc <方法> [参数 JSON] [--write] [--idempotency-key 键]` | 原样调用契约里的任何方法 |
| `serve` | 在前台运行本机服务端（开发环境） |

装好的 Ruddan 由启动器（`install/lib/launcher.mjs`）处理启动、停止、后台服务、自检、备份和卸载。运行 `ruddan help checkpoint` 或 `ruddan workspace --help` 可查阅扩展命令的用法。

## 委派与协作

先运行 `ruddan thread list` 选中父对话。下列命令中的 `$parent` 和 `$task` 分别是对话、任务的标识，均可用唯一前缀。需要跨设备查看时在每条命令中指定同一个 `--env`。第一次创建任务时为这项工作选定一个唯一的操作标识。

```sh
ruddan delegate create "$parent" "找出移动端布局问题" --agent codex --worktree new --idempotency-key review-042 --json
ruddan delegate list "$parent" --json
ruddan delegate message "$parent" "$task" "优先检查 320 像素宽度" --attempt 1
ruddan delegate list "$parent" --messages
```

默认在共用项目目录工作。需要独立 Git 目录时使用 `--worktree new`。可附加 `--model`、`--effort`、`--instance` 或 `--title`。命令返回操作结果，任务进度查看 `data.tasks`，最新一次尝试是 `attempts` 的最后一项。发送消息时第一个参数是发信的对话。留言不会批准请求，也不会自动输入终端。

例如 `--agent codex --model gpt-5.5 --effort high` 或 `--agent claude --model claude-opus-5-5 --effort max`。只有支持该档位的主机和模型才接受请求。省略 `--effort` 时沿用智能体的程序默认值。父子两端的 `delegate list` 都可查看创建时的模型和强度。重试沿用原配置，想改选模型或强度请新建任务。

停止、重试、复位和状态核实须从父对话操作。把核对过的序号或完整尝试标识填入 `--attempt`。旧尝试的请求不会作用于新尝试。连续三次启动失败后先排查原因，再运行 `delegate reset`。复位只解除熔断，确认需要重试时再运行 `delegate retry`。只有在主机上核实了真实状态才能用 `confirm-running` 或 `confirm-stopped`，后者须给出 `--exit-code`。没有退出证据时请保留未知状态。

写命令均支持 `--idempotency-key`。如果连接中断，先按回执中的指引查询结果。重复同一请求时使用原键和相同参数。执行新操作请换新键。

## 补存与安装许可

用 `ruddan thread list --all` 找到线程，指定完整标识或唯一前缀。每次核对和操作都须指向同一环境。

- 如果 `ruddan checkpoint list <线程> --json` 返回 `data.pending`，先排除磁盘、Git 或目录问题，再把 `data.pending.turnId` 传给 `--turn`。补存使用当前文件内容，原任务不会重发。成功时排队消息可能立即发出。若需取消排队，请先在界面处理。
- 一次补存操作可以指定一个唯一的 `--idempotency-key`。若收到 `outcome_unknown`，请先重新列出检查点。确需重试同一次操作时保持线程、回合和键一致。遇到中断的回滚，请回到本机界面确认备份。
- 在本机运行 `ruddan workspace install-info <线程> --json`，逐项核对 `data.projectRoot`、`data.cwd`、`data.command` 与 `data.approved`，确认后把这次的 `data.version` 传给 `--expected-version`。许可对项目中使用相同参数的工作树生效。这两条命令只修改许可，既不会立即安装，也不会终止已经启动的程序。配置或状态有变化时，重新读取并核对新版本。

## 这次连到谁

| 写法 | 连到 |
| --- | --- |
| `--url <地址>` | 这个地址。本机回环的 `http://` 地址算本机；其余是远程路由，要先配对过 |
| `--env <环境>` | 环境簿里的一个环境（标识前缀或名字） |
| `MARINA_URL` / `MARINA_PORT` | 启动器交代下来的本机服务端 |
| 已安装，服务停止或记录失效 | 提示启动或核对状态。仍能查看环境簿、帮助或指定目标 |
| 直接运行源码且未指定地址 | 本机 `http://127.0.0.1:47100` |

本机走一次性的 `POST /api/rpc`（内核在回环监听上留给脚本与命令行的入口，每次调用各算一条本机连接）。
远程走 WebSocket 与完整的握手：先核对对方是不是预期的环境，再发凭据（`@marina/connect`）。

这台设备自己记的东西放在 `MARINA_HOME/data/client/`（只给了 `MARINA_DATA_DIR` 时在它下面的 `client/`；都没有就在 `~/.marina/client/`）：
`environments.json` 是环境簿，不含秘密；`credentials.json` 是凭据库，权限 0600。

## `--json` 回执

```
{"ok":true,"command":"pair create","data":{…},"next":["在另一台设备上运行：ruddan pair redeem … --url ws://…"]}
{"ok":false,"command":"thread list","error":{"code":"not_running","message":"本机没有运行 Ruddan 服务端（…）"},"next":["启动它：ruddan serve …"]}
```

- 形状固定：成功是 `ok, command, data, next`，失败是 `ok, command, error, next`，都只有一行，都走标准输出。
- `next` 是「下一步」，是回执的一部分。
- `error.code` 是服务端的错误码（`permission_denied`、`unauthorized`…）或命令行自己的（`not_running`、`not_paired`、`pairing_rejected`、`usage`…）。
- 退出码：0 办成了；1 没办成；2 用法错了。
- 用 `rpc` 发起写操作时加 `--write`。专用的补存和许可命令已经标明写操作。若回执丢失，命令行不会自动重发，返回 `outcome_unknown` 和核对提示（FR-RMT-16）。`--idempotency-key` 对支持按 `commandId` 去重的方法有效。

## 和启动器的约定

启动器把不认识的命令转过来：`<私有 node> <程序副本>/apps/cli/<bin 入口> <子命令> [参数…]`，工作目录是程序副本，
环境变量 `MARINA_HOME`、`MARINA_DATA_DIR`、`MARINA_PORT`（没在运行时为空）、`MARINA_URL`（没在运行时为空）。
启动器无法确认本机服务时用内部标记 `MARINA_LAUNCHER_UNAVAILABLE` 告知 CLI。命令不会尝试旧端口或默认端口。`--env` 和 `--url` 仍由调用方显式选择。
`bin` 在 `package.json` 里声明（启动器的 `cliEntry` 读它）。

`serve` 在装好的 Ruddan 里走不到这里（启动器自己接管）。但如果有人绕过启动器直接调用这个入口，而 `MARINA_HOME/bin/marina` 存在，
它会转给启动器的 `__run`，免得出现两个服务端、两份端口记录。仓库里直接运行时，起 `apps/server/src/main.ts`。

## 验证了什么、没验证什么

**验证了**：

- `test/cli-live.test.ts` 对着**内核的真实服务端**（`createApp`，远程网关只绑回环地址）跑通：本机的 `POST /api/rpc`；
  探测与登记地址；生成配对码；用配对链接经**真实的远程网关**配对（两次 hello 的握手）；远程列线程、列待办、查状态；
  **作用域逐个方法校验**（只读设备连上了也建不了线程）；需要审批的配对（等审批 → 批准 → 认领）；吊销之后要重新配对；
  忘掉环境时连同凭据删掉，凭据库权限 0600，环境簿里没有任何秘密。命令行每个命令都是真的起一个进程来跑。
- `test/cli.test.ts`：帮助与每条子命令的用法、用法错误的退出码、服务端没在运行时的话、`--json` 回执的形状、选择器、状态放在哪里。
- `test/delegate-live.test.ts` 通过临时 Git 项目和回环服务核对独立工作树、双向消息、权限、旧尝试、熔断复位和重启后的人工核实。
- `test/workspace-live.test.ts` 使用临时 Git 项目和独立回环服务，核对回合补存、重复请求、配置过期、授权与撤销。安装命令不应执行。
- `test/write-receipt.test.ts` 模拟请求送达后连接断开、回执截断和回执缺失，检查调用次数、错误码及核对指引。
- `install/packaging/single/accept.mjs` 从内置的私有 Node 启动命令行，覆盖帮助、环境状态、线程与检查点查询。

**没验证**：

- 各平台的安装验收范围见[单文件说明](../../install/packaging/single-executable.md)。本机 Windows 服务启动与信号转发仍待验证。
- `--wait` 等审批的两分钟上限是写死的，没有做成参数。

## 已知限制

1. **凭据库是明文落盘的文件**（权限 0600），不是操作系统的凭据库。原因与接法见 `packages/connect/HANDOFF.md`。桌面壳应当换成系统凭据库。
2. 线程消息、收件箱的审批和提问回复请用界面，或者 `ruddan rpc thread.respond` / `inbox.resolve`。项目安装许可与收件箱审批相互独立。
3. `apps/cli` 对 `@marina/connect` 走的是相对路径（集中在 `src/connect.ts` 一处），因为统一 `npm install` 之前这个新包还没有链接。链接之后把那一行换成包名。

## 开发

```
node apps/cli/src/main.ts --help
node --test apps/cli/test/*.test.ts
```
