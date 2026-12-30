# provider-claude/ — Claude Code 驱动（A3a）

原生协议层（FR-PRV-02、13）：直接对官方 `claude` 命令行的流式协议，不装 SDK，没有任何第三方依赖。始终运行用户本机安装的、未修改的官方程序，登录留在它自己的流程里。

| 文件 | 内容 |
| --- | --- |
| `src/protocol.ts` | 协议帧的编解码、行切分、活动摘要。只有纯函数 |
| `src/session.ts` | `ClaudeSession`：把帧翻译成提供方事件、把操作翻译成帧。不碰进程，可以拿真实录制的帧直接测 |
| `src/driver.ts` | 起进程、接管道；命令行的组成；能力声明 |

## 怎么接

`createClaudeAdapter(options)` 返回一个 `ProviderAdapter`（id 是 `claude`），登记进适配器表即可。不带选项的 `claudeAdapter` 一律按监督模式、不恢复旧会话。

- **运行模式**：`StartSessionInput.mode`（适配器选项 `permissionModeFor` 只是后备）。不给就按监督。
- **恢复**：提供方在 `init` 帧里公布会话标识，驱动发 `session.ready`，请编排器存起来；重启后经 `StartSessionInput.resumeSessionId` 带回（适配器选项 `resumeTokenFor` 只是后备），驱动带 `--resume` 启动。
- **环境变量**：`envIsComplete` 打开时，`input.env` 按完整环境对待（接上 `apps/server/src/providers/` 的启动计划，按白名单）。默认沿用现有约定：它是加在服务进程环境之上的变量。
- 线程的运行模式在启动时确定。驱动不实现永久修改线程权限的 `setMode`。原生计划只在回合边界切换。

## 先计划再执行

调用 `writeWithReceipt(text, images, model, effort, true)` 请求计划。模型在启动时选定，驱动会拒绝本轮临时指定的不同模型。线程若开了完全访问，先切回监督模式并重启会话，以便保留人工审批通道。

1. 驱动等待当前回合结束，再用 [Claude Code 的控制协议](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py) 请求 `set_permission_mode`。只有同一请求的成功回执明确给出 `plan` 后，才向命令行写入正文与图片。此时 `sent` 表示已写入程序输入流。程序返回的 `result` 才能确认回合结果。
2. [ExitPlanMode](https://code.claude.com/docs/en/agent-sdk/typescript#exitplanmode) 需要人作决定。卡片使用工具原名，关闭自动放行。允许后 Claude 有可能在这一轮继续执行。拒绝时可以附加修改意见。驱动只展示对话和程序明确传回的计划文字，不从工具参数中的磁盘路径读取文件。
3. 下一次普通发送前，驱动等待 `default` 或 `acceptEdits` 回执，恢复原来的运行方式。程序没有明确确认、回报的模式不符、等候超过十秒或用户取消时，尚未发送的正文不会自动重发。

在 Claude Code 2.1.358 上用本机模拟 Messages 接口核对了两种恢复路径和人工允许、拒绝。没有请求线上模型。计划模式遵循 [Claude 的权限语义](https://code.claude.com/docs/en/agent-sdk/permissions#plan-mode-plan)，不提供操作系统级隔离。

## 发出的事件

`started`、`session.ready`、`text.delta`、`tool.call`（带工具输入）、`tool.result`（只放预览）、`permission.request`（带类别、确切的命令与文件、每个选项是放行还是拒绝）、`question`、`usage`、`rateLimited`、`background.started` / `background.ended`、`turn.ended`、`exited`。

- 当实例自检确认支持 `--include-partial-messages` 时，驱动读取顶层 `stream_event` 的文本块增量，按消息和块编号与最终帧对齐。无法确认支持时按整条助手消息传递。思考过程、工具结果里的大段输出、子智能体自己的帧（带 `parent_tool_use_id`）都不往前传。
- 后台任务按清单、开始、更新和收尾通知对账。重复通知只结算一次。失败与停止保留原因，未识别的进度不会提前结束任务。任务从清单消失却未收到明确结果时，记录为未确认。
- 中断或结束会话时没等到结果的消息，算「被中断」，不算出错。

## 哪些核实过，哪些是近似

**真实录制确认**（Claude Code 2.1.322，样本在 `test/fixtures/recorded-2.1.322.ndjson` 与 `recorded-tasks-2.1.322.ndjson`，取自标杆仓库 t3code 的测试夹具，只读参考）：

- `system/init` 带会话标识；`assistant` 帧里的文本块与工具调用块；工具结果以 `user` 帧回给模型，出错时带 `is_error`
- `result` 帧：成功、出错（`is_error`、`terminal_reason`、`errors`），以及用量字段
- `system/api_retry`：限流时提供方自己重试，带 `error_status: 429`
- 后台任务：`background_tasks_changed`、`task_started`、`task_updated`、`task_notification`
- 控制应答的信封（`subtype` 为 `success` 或 `error`、`request_id`），以及提供方对认不出的请求的措辞
- 启动参数 `-p --output-format stream-json --input-format stream-json --verbose`

**近似，待用真实提供方录制替换**：

- 审批请求的子类型名：`can_use_tool` 与 `permission_prompt` 两个都认
- 中断请求 `{ subtype: 'interrupt' }`；命令行不认时退回给进程发中断信号
- 回答提问（`AskUserQuestion`）时 `answers` 的形状；多选的提问只按单选处理（录制里没有这种样本）
- `--permission-prompt-tool stdio` 与 `--permission-mode` 的各个取值在不同版本上是否都可用

## 没有做的

- “自动”模式、分叉、回滚、子智能体起止汇报尚未核实，驱动不声明这些能力（DP-3）。
- 增量与去重使用协议夹具验证。尚未对真实账号的实时转录、回合内引导进行端到端验证。主机的普通排队不依赖驱动原生引导。
