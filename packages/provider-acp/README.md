# provider-acp/ — ACP 通用驱动（A3c）

Agent Client Protocol 的通用驱动（FR-PRV-02、13）。任何会说 ACP 的智能体都走它：智能体是服务端、Ruddan 是客户端，一条消息一行 JSON-RPC 2.0，走标准输入输出。驱动只讲协议，不装 SDK，没有任何第三方依赖。始终运行用户本机安装的、未修改的官方程序，登录留在它自己的流程里。

| 文件 | 内容 |
| --- | --- |
| `src/protocol.ts` | 线格式：切行、JSON-RPC 编解码、握手、会话更新、权限请求、提问的翻译。只有纯函数 |
| `src/session.ts` | `AcpSession`：会话状态机。不碰进程，可以拿手写的消息序列直接测 |
| `src/driver.ts` | 起进程、接管道；能力声明；`createAcpAdapter` |
| `src/protocol.test.ts`、`src/session.test.ts`、`src/driver.test.ts` | 纯函数测试、消息序列测试、真实子进程测试 |
| `test/fixtures/fake-acp-agent.mjs` | 假 ACP 智能体，按第 1 版协议应答，只用于测试 |

## 怎么接

`createAcpAdapter(options)` 返回一个 `ProviderAdapter`（id 是 `acp`），登记进适配器表即可。选项都是可选的：

- `client`：握手时告诉智能体对面是谁，默认 `{ name: 'marina', version: '0.1.0' }`。
- `envIsComplete`：接上 `apps/server/src/providers/` 的启动计划时打开，`input.env` 就按完整环境对待（白名单）。默认沿用现有约定：它是加在服务进程环境之上的变量。

命令与参数原样照用（各家的 ACP 入口不一样，由注册表给，驱动不添自己的参数）。续接与保存会话标识都走契约：

- `StartSessionInput.resumeSessionId` 给了就恢复会话：第 1 版的智能体要在握手里声明 `loadSession`（走 `session/load`），第 2 版走 `session/resume`。恢复失败或智能体不支持时如实发一条 `notice`（是提示，不是错误：线程不该因此显示成失败），再开新会话，不装作恢复成功。
- 会话建好后发 `session.ready`（带智能体给的会话标识），编排器把它存起来，重启后带回来。

请求作废：中断回合时协议要求把挂着的请求都回“已取消”。这些请求是 Ruddan 替人作废的，不是人答的，所以驱动同时逐条发 `request.cancelled`，请编排器把对应的待办撤回，之后人再去点也得不到“已送出”的假象。编排器那条留痕目前写的是“提供方撤回”，实际起因是这一轮被中断——两件事在线程里挨着出现，看得出先后。结束会话（`kill`）时不逐条发：编排器收到 `exited` 会统一收掉。

## 能力声明（如实）

| 能力 | 值 | 依据 |
| --- | --- | --- |
| `permissionModes` | `supervised`、`autoAcceptEdits` | ACP 的智能体本来就会来征求批准；自动接受编辑由 Ruddan 这一侧的权限裁决完成（只放行提供方明确标为放行的文件修改选项） |
| `structuredRequests` | true | `session/request_permission` 与 elicitation 都是结构化的 |
| `detectsTurnEnds` | true | 第 1 版看 `session/prompt` 的应答，第 2 版看 `state_update` 的 `idle` |
| `reportsUsage` | true | 智能体给出用量时转发；给不出就不报，不估 |
| `supportsResume` | true | 见上 |
| `supportsQueue` | true | 回合进行中收到的消息排到下一轮 |
| `supportsSteer` | false | ACP 没有回合中插话的标准做法 |
| `supportsFork`、`supportsRollback`、`supportsImageInput`、`supportsPlan`、`supportsSubagents` | false | 没有核实；只发文本提示 |

**不声明 `auto` 与 `fullAccess`**：这两档要求提供方自己不再来问，ACP 驱动做不到；它仍然会来问的请求，Ruddan 照样问人，不替人应答。

## 哪些核实过，哪些是近似

**核实的**：方法名与报文形状对照标杆仓库 t3code 的 `packages/effect-acp`（只读参考，未执行其代码）：

- `initialize`、`session/new`、`session/load`、`session/resume`、`session/prompt`、`session/cancel`、`session/close` 的参数
- `session/update` 的 `agent_message_chunk`、`tool_call`、`tool_call_update`，以及第 2 版的 `state_update`
- `session/request_permission` 的选项形状（`optionId`、`name`、`kind`）与应答（`{ outcome: { outcome: 'selected', optionId } }` 或 `{ outcome: 'cancelled' }`）
- 第 1 版的 `PromptResponse`（`stopReason`、可选 `usage`）与第 2 版的空应答加 `state_update`
- elicitation 的 `mode: 'form' | 'url'`、`requestedSchema` 与 `{ action: 'accept' | 'decline' | 'cancel' }` 应答形状

**近似，待用真实提供方录制替换**：

- 提问的请求名：第 1 版前后改过名，`session/request_elicitation`、`session/request_input`、`elicitation/create`、`session/elicitation/create` 四个都认
- 握手统一发第 1 版（`protocolVersion: 1`），智能体回第 2 版时按第 2 版处理；两种应答里的 `agentInfo`/`agentCapabilities` 与 `info`/`capabilities` 都认
- 限流：ACP 没有标准错误编号，只能按错误说明里的字样判断，认不出就不报
- 直接输入文字拒绝审批：协议没有“拒绝并带反馈”的表达，因此回“拒绝这一次”（没有可拒绝的选项就回“取消”），再把这段文字排到下一轮发给智能体（FR-PRM-05）
- 工具类别：`execute` → 执行命令，`edit` → 修改文件，其余（含 `delete`、`move`）一律按“其他”，宁可多问

## 没有做的

- 不提供读文件、写文件、终端、MCP 这些客户端能力；智能体来调就如实回 `Method not found`。
- 不控制智能体自己的模式与配置（`session/set_config_option`），也不实现 `setMode`：做不到即时切换就不假装。
- 不往前传思考过程、计划、模式变化、以及 `tool_call_update` 里的逐段内容；契约里没有对应的事件。
- 智能体往标准输出写了协议之外的一行（比如启动横幅）：忽略，并在线程里提示一次（`notice`，不算错误）。连续大量出现时也不会放弃会话，只是不再重复提示。
- 没有用真实提供方录制过夹具：`test/fixtures/fake-acp-agent.mjs` 与测试里的消息序列都是照协议文档手写的脚本。
