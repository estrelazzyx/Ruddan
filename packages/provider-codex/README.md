# provider-codex/ — Codex 驱动（A3b）

原生协议层（FR-PRV-02、13）：直接讲官方 `codex app-server` 的本地协议，不装 SDK，没有任何第三方依赖。始终运行用户本机安装的、未修改的官方程序，登录留在它自己的流程里。

| 文件 | 内容 |
| --- | --- |
| `src/protocol.ts` | 线格式：切行、JSON-RPC 编解码、握手、审批与提问请求、通知的翻译。只有纯函数 |
| `src/session.ts` | `CodexSession`：会话状态机。不碰进程，可以拿手写的消息序列直接测 |
| `src/driver.ts` | 起进程、接管道；模式到策略的映射；命令核对；能力声明 |
| `src/rollback.ts` | 用短连接建立 Codex 原生分支，核对来源、目录和历史回合 |
| `src/plan.ts` | 核对计划与普通模式的预设，提取当前回合已完成的计划 |
| `src/protocol.test.ts`、`src/session.test.ts`、`src/driver.test.ts` | 纯函数测试、消息序列测试、真实子进程测试 |
| `test/fixtures/fake-codex-app-server.mjs` | 假的 codex app-server，只用于测试 |
| `test/fixtures/scripted-*.ndjson` | 手写的消息序列（**不是真实录制的**），驱动回放测试 |

## 怎么接

`createCodexAdapter(options)` 返回一个 `ProviderAdapter`（id 是 `codex`），登记进适配器表即可。选项都是可选的：

- `permissionModeFor(threadId)`：契约 v1 之前用的接法。现在线程的模式随 `StartSessionInput.mode` 一起给，这个选项留作兜底。不给就是监督。
- `envIsComplete`：接上 `apps/server/src/providers/` 的启动计划时打开，`input.env` 就按完整环境对待（白名单）。默认沿用现有约定：它是加在服务进程环境之上的变量。

服务端将用户填写的 `codex` 规范化为 `codex app-server`。显式提供子命令时只保留一次。直接调用驱动时需要给完整命令，策略由当前线程的运行模式决定。

- 拒绝 `--dangerously-bypass-approvals-and-sandbox`、`--full-auto`、`--yolo`
- 拒绝 `--ask-for-approval`、`-a`、`--sandbox`、`-s`
- 拒绝配置项 `approval_policy`、`sandbox_mode`（`-c`、`--config`、`--config=` 三种写法都查）

线程创建和续接使用下表中的策略。计划回合临时采用更严格的设置。

| Ruddan 的模式 | codex 的 approvalPolicy | codex 的 sandbox |
| --- | --- | --- |
| 监督（默认） | `untrusted` | `workspace-write` |
| 自动 | `on-request` | `workspace-write` |
| 完全访问（线程显式选了才用） | `never` | `danger-full-access` |
| 自动接受编辑 | 没有对得上的组合，回落到监督，界面上不展示 | |

普通线程有 `resumeSessionId` 时优先调用 `thread/resume`。续接失败会先发一条 `notice`，再通过 `thread/start` 建立空会话。只有线程准备好后才发带原生线程编号的 `session.ready`。

回滚时，驱动按 [Codex app-server 协议](https://developers.openai.com/codex/app-server/) 调用 `thread/read`、`thread/turns/list` 和带 `lastTurnId` 的 `thread/fork`。仅请求元数据，按顺序核对原始回合和新分支的回合编号及结束状态。若 CLI 忽略了目标边界，或缺少核对所需字段，恢复会在修改 Git 前停止。每次重新接入该分支时，`requiredTurnId` 指定最后一个已确认的回合。会话或最后一轮不匹配时停止发送，并保留原生会话编号。

发送消息使用 `writeWithReceipt`。收到带回合编号的启动应答、开始或结束通知后才标为已送达。启动失败、明确拒绝或排队时退出会标为失败。消息已经写入但没有接收凭据时标为未确认，主机不会自动重放。

请求作废：codex 自己了结了一条还没人答复的请求时会发 `serverRequest/resolved`（比如那一轮被中断）。驱动收到后发 `request.cancelled`，请编排器把对应的待办撤回——留痕写明不是人答的，之后人再去点也得不到“已送出”的假象。这条通知在 `turn/completed` 之前或之后到都接得住；驱动不会一回合一结束就替 codex 说请求作废了。

模型：`StartSessionInput.model` 给了，建线程和续接（`thread/start`、`thread/resume`）都带上它。发消息时给的模型只作用于那一轮（`write(text, images, model)` → `turn/start` 的 `model`）：用 `@` 指定一次，下一轮不指定就回到线程自己的模型，驱动不替人记住。

图片：`write(text, images, model)` 里的图片放进 `turn/start` 的 `input`，每一张是 `{ type: 'image', url: 'data:<类型>;base64,…' }`。类型由编排器按文件头认出来，驱动不信客户端声明的 MIME，也不接受本机路径。只带图片、没有文字的消息照发；既没有文字也没有图片的才不产生回合。

## 先计划再执行

调用 `writeWithReceipt(text, images, model, effort, true)` 请求原生计划。驱动首次使用前向当前进程请求 `collaborationMode/list`，同时核对 `plan` 和 `default`。普通会话无需额外探测。十秒内没有确认、计划或恢复能力缺失、无法确定模型时，正文保留为未发送。

每次计划使用 [turn/start 的 collaborationMode](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/turn.rs)、`readOnly` 和 `untrusted`，由官方程序提供内置指令。显式指定的模型和推理力度优先。同一模型沿用线程原有力度，临时换模型时不用旧模型的力度。下一次普通回合显式恢复 `default`、线程策略和目标模型。切换失败、回合出错或中断后，依赖此次切换而排队的消息不会自动发出。

驱动只把当前线程、当前回合已完成的 `plan` 条目转成正文。按条目标识合并完成通知和快照，忽略预览增量。与官方 CLI 0.180.0-alpha.5.1 的联测使用本机模拟 Responses 接口，覆盖计划和普通模式交替、临时指定模型及恢复，没有请求线上模型。

## 能力声明（如实）

| 能力 | 值 | 依据 |
| --- | --- | --- |
| `permissionModes` | `supervised`、`auto`、`fullAccess` | 见上表 |
| `detectsTurnEnds` | true | `turn/completed` 明确带着 completed、interrupted、failed |
| `structuredRequests` | true | 审批与提问都是结构化的反向请求 |
| `reportsUsage` | true | `thread/tokenUsage/updated`；`contextUsedPct` 由最近一次的 totalTokens 与上下文窗口算出 |
| `supportsResume` | true | `thread/resume` |
| `supportsQueue` | true | 回合进行中的消息由驱动排到下一轮 |
| `supportsSubagents` | true | 读取 `subAgentActivity` 和 `collabAgentToolCall.agentsStates` 中各个接收方的实际状态。工具调用结束时仍在运行的子智能体继续保留，审批显示来源（FR-PRM-04） |
| `supportsImageInput` | true | `turn/start` 的 `input` 里放图片项（FR-THR-05）；形状是近似的，见下 |
| `supportsModelSelection` | true | `thread/start`、`thread/resume` 带 `model`（FR-THR-01） |
| `supportsTurnModel` | true | `turn/start` 带 `model`，只管一轮（FR-THR-05 的 `@` 模型） |
| `supportsSteer` | false | 协议里有 `turn/steer`，驱动还没实现，不声明 |
| `supportsRollback` | true | 只在按回合建立原生分支且读回核对成功后恢复文件 |
| `supportsPlan` | true | 原生计划与普通模式须先经当前进程确认 |
| `supportsFork` | false | 尚未提供独立创建分支的操作 |

## 哪些核实过，哪些是近似

**核实的**（对照标杆仓库 t3code 的 `packages/effect-codex-app-server`，它由 codex 官方协议 schema 生成；只读参考，未执行其代码）：

- `initialize` → `initialized` 两步握手；`thread/start`、`thread/resume`、`turn/start`、`turn/interrupt` 的参数
- `turn/completed` 的状态；`item/started`、`item/completed` 的条目形状；`item/agentMessage/delta`
- `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 与四种决定；旧式的 `execCommandApproval`、`applyPatchApproval` 与它们的决定
- `item/tool/requestUserInput` 的问题形状与应答；`mcpServer/elicitation/request` 的四种模式
- `thread/tokenUsage/updated`、`account/rateLimits/updated`、`error`、`serverRequest/resolved`

[本机协议验收](../../evals/providers/README.md)使用正式 Codex CLI 和回环 Responses 端点，覆盖新建、重启、恢复、切换模型、转交历史摘录及用量归属。恢复会话时可能重发上轮的用量通知。驱动按实际回合编号核对，早于启动回执的通知暂存，过期回合不会计入新一轮。

在预览中选定原生续接时，编排器把 `requireResume` 传给驱动。若原会话无法续接，此次发送失败，用户可另行预览摘录或选择从空会话开始。驱动不会擅自更换会话。

**有待确认的部分**

- 计划和恢复策略已在本机模拟接口核对。各模式下每种工具的实际权限仍取决于用户的程序版本和管理员配置。
- 命令里哪些写法会被 app-server 接受：按命令行的习惯写法拦
- 额度与限流只能看错误里的字样或 HTTP 429；`resetsAt` 按“纪元秒”换成毫秒
- `contextUsedPct` = 最近一次的 totalTokens ÷ 上下文窗口
- `serverRequest/resolved` 相对 `turn/completed` 的先后：没有核实，两种顺序都处理
- 模型切换在官方 CLI 和本机模拟接口上验证过。图片项仅在协议样例和测试驱动上验证过。
- 命令里要不要 `-c thread_unload_delay_secs=0` 之类的东西（标杆实现会加）：没有加，等真实使用时看需不需要

## 没有做的与已知限制

- **不实现** `account/chatgptAuthTokens/refresh`、`attestation/generate`：codex 来要就回 JSON-RPC 错误，并发一条 `error` 说明。Ruddan 不读取、不存储、不转发任何凭据（平台红线）。
- **不实现** `item/tool/call`（客户端提供的动态工具）、`item/permissions/requestApproval`（申请一组权限）：同样回错误。
- MCP 的表单请求只接得住“单个不涉密的文本项”；要密码、要开网页、一次多项的都婉拒并说明。
- 审批卡上只有三种处理：允许、本次会话内都允许、拒绝。协议里的 `cancel`（拒绝并中止整轮）不在卡片上，中止用线程的停止。
- 新式的审批拒绝时带不了话：直接输入文字时先拒绝，再把这句话排到下一轮发给 codex（FR-PRM-05）。旧式的两种审批拒绝时能直接带上。
- codex 自己了结了一条请求（`serverRequest/resolved`，比如那一轮被中断）之后，驱动不再把答复送出去，并发 `request.cancelled` 请编排器撤回待办（见上「请求作废」）。进程退出时不逐条发：编排器收到 `exited` 会统一收掉。
- 不转发思考过程、计划预览、命令原始输出流和各类警告。
- **不实现 `setMode`**：策略在线程建立时定下。`turn/start` 虽然也能带策略，但只对下一轮生效，做不到“运行中即时切换”，所以不假装切过去了。要即时生效，请结束会话后带着新的模式与 `resumeSessionId` 重开（与 Claude 驱动的做法一样）。
- 单元测试中的假 app-server 与消息夹具仍使用手写脚本。真实程序验证采用本地模型替身，不需要用户账号。
