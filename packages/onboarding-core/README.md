# @marina/onboarding-core

首启向导与设置作用域的核心逻辑。只产出状态、文案和「要做什么」；发现智能体、建线程、发消息都由服务端注入或执行。
运行时只依赖 Node 内置模块；`@marina/contracts` 只在类型检查时用到。

服务端在 `apps/server/src/onboarding/` 调用本包，通过本机 RPC 把进度与告知提供给 `apps/web/src/features/onboarding/`。从 Web 的设置页或 `/#/welcome` 打开。空环境自动引导，明确的深链接保持原状。

## 做了什么

| 需求 | 导出 | 说明 |
| --- | --- | --- |
| FR-INS-03 | `FirstRunWizard`、`reduceFirstRun`、`nextStep`、`planFirstMessage` | 首启向导的状态机：扫描智能体、打开或克隆项目、发第一条消息，按顺序走；状态可持久化，重启后从断点继续 |
| FR-INS-04 | `runFirstRunScan`、`triage`、`KNOWN_AGENTS` | 扫描分流：一个都没装时给出官方安装指引和「通用终端」入口 |
| FR-INS-05 | `buildDisclosure` | 首启告知：数据存哪里、默认不上报任何使用数据、如何完全退出；文案由服务端传入的事实拼出来 |
| FR-INS-03 | `openProject`、`cloneProject` | 打开目录，或克隆仓库。克隆只用参数数组调用 git，不执行项目里的任何命令 |
| FR-OPS-01、02 | `Settings`、`SettingsRegistry` | 设置分设备级与环境级；不可用的目标不回落；「全部环境」是一次显式的批量修改，由客户端逐个环境去做 |
| FR-I18N-01 | `messages.ts`、`guidance.ts` | 向导的全部文案中英文各一份，外置 |

## 几条要紧的规则

- **扫描是被动的。** `CheckAgent` 只能报告状态与版本，不得启动会话、触发登录或运行 hooks（需求文档 6.1）。这个包自己不启动任何进程，除了 `cloneProject` 调 git。
- **分开报告可执行状态和登录状态。** 找不到程序、没有登录、自定义程序路径失效、只有登录 shell 能找到、登录状态未知分别展示。自检不根据版本号臆测账号状态。
- **检查函数改不了归属。** 结果里的标识、名称、程序名一律以清单为准。
- **登录只在官方程序里。** 指引写的是「在该智能体自己的官方命令行里登录」，Ruddan 不替用户登录，也不读凭据（DP-4）。
- **第一条消息固定为监督模式。** `usable` 表示已确认可用，`selectable` 表示有适配器但登录状态待用户核对。打开通用终端需要单独确认，空输入只启动会话。
- 新装环境可调用 `buildDisclosure`。已有环境从数据目录和本机实际授权项生成告知。旧版只保存过的偏好不会开启统计。详见[本机使用数据说明](../../README.md#查看和导出本机使用数据)。
- **设置没有「全局默认值」这个概念。** 往离线或不存在的环境写，报 `target-unavailable`，哪里都不写。`applyToAll` 要求调用方列出环境，逐个执行并报告每个环境的结果，之后互不同步。

## 安装指引的核实情况

`KNOWN_AGENTS` 里每个智能体带一个 `install.status`：

- `reachable` 的 HTTPS 入口可以展示。iFlow 的指引仍为 `unverified`，界面不会把未经核实的地址作为安装入口。
- `none` 表示暂无可展示的安装入口。

## 接线

### 与契约的对应

线上的形状（`FirstRunState`、`ScanSummary`、`DisclosureItem`、`OpenedProjectView`）在 `@marina/contracts` 的 `onboarding.ts`，与本包的类型逐字段一致，服务端可以直接把本包的结果放进去。

| 契约方法 | 参数 → 本包 | 本包的结果 → 契约的结果 |
| --- | --- | --- |
| `onboarding.get` | 无 | 读取进度、版本号、下一步、是否自动进入、工作目录及当前告知 |
| `onboarding.dismiss` | 可选 `revision` | 保留进度，关闭自动进入 |
| `onboarding.folders` | 可选 `path`、`offset`、`search` | 本机目录名，按层读取，每页 80 个 |
| `onboarding.back` | `step` | 退回扫描或选择项目，保留已确认的告知 |
| `onboarding.acknowledge` | 无 | 派发 `disclose.acknowledged`，返回 `OnboardingView` |
| `onboarding.scan` | 服务端的被动自检作为 `checkAgent`，跑 `runFirstRunScan` | `OnboardingView & { summary }`，再派发 `scan.completed` |
| `onboarding.openProject` | `{ path }` → `openProject(path)` | `project: OpenedProjectView`；`id` 由服务端给 |
| `onboarding.cloneProject` | `{ remote, parentDir, ref?, depth? }` → `cloneProject` | 同上，再派发 `project.cloned` |
| `onboarding.skipProject` | `{ reason }` → 派发 `project.skipped` | `OnboardingView` |
| `onboarding.firstMessage` | `{ text, driverId? }` → `planFirstMessage(state, { text, driver: driverId })` | 服务端建线程（监督模式）、发送，派发 `firstMessage.sent` |

写入时可以带 `revision`，防止跨窗口覆盖。服务端只接受监督模式。项目线程必须沿用向导登记的目录，临时线程可以指定 `cwd`。创建和发送分开保留回执，启动恢复只核对已有结果，不自动重放操作。首启暂不支持指定 `providerInstanceId`。

### 设置

契约里设置只有两个方法，都只管**环境级**：

- `settings.get` → `{ settings: EnvironmentSettings }`
- `settings.update({ patch, confirmToken? })` → `{ settings }`。含 `defaultMode` 或 `networkAccess` 的修改要二次确认：第一次返回 `confirmation_required` 并带 `confirmToken`，带上它重发才生效。

所以服务端没有 `settings.applyToAll`：一个服务端只认识自己，「全部环境」的批量修改由客户端拿到环境列表后逐个调用 `settings.update`。
本包的 `Settings.applyToAll` 留作客户端可以复用的纯函数（给定环境列表，逐个执行并报告每个环境的结果）；设备级设置（`DeviceSettings`）服务端不保存、不同步，由设备自己用 `Settings` 的设备级接口管。

实际主机用同一环境的 SQLite 表 `onboarding_progress` 持久化进度。库中的 JSON 存储接口供独立调用方使用。

### 给 Web 界面

- 状态和动作都经服务端：读 `onboarding.get`，发上面这些方法。Web 只负责渲染。这些方法在 `hello` 的 `implemented` 里出现之前不可用，界面上不要假装能点。
- 文案不用重抄，从两个纯数据的子路径拿（不含任何 Node 模块，可以直接进浏览器）：
  - `@marina/onboarding-core/messages`：`STEP_TITLE`（四步的标题）、`AGENT_STATUS`（检测结果的标签）、`SCAN_OUTCOME`（每种结论的标题和一句指引）、`GENERIC_TERMINAL_LABEL`。
  - `@marina/onboarding-core/guidance`：`KNOWN_AGENTS`（标识、名称、官方安装指引地址和核实状态）、`NO_GUIDE`。
- 每个文案都是 `{ zh, en }`，用 `pick(text, locale)` 或自己取。
- 首启告知的正文随 `onboarding.get` 下发，Web 不需要 `buildDisclosure`。

## 已知限制

- 克隆的超时路径（`E_TIMEOUT`）没有测试覆盖：没法让 git 稳定地卡住。失败路径（分支不存在等）有测试。
- 自检只运行版本检测。无法核对登录时仍显示「未确认登录」，不读取官方命令行的凭据文件。
- `cloneProject` 只做了克隆。工作树、安装命令、`marina.json` 的解析归 `apps/server/src/workspace/`。
- 打开项目时如果数据目录在项目目录里面（开发期把 `.data` 放在仓库里），这里不拦；拦的是附件存储（见 `@marina/security-core`）。
- 本包与契约各有一份同名同形的类型（`FirstRunState`、`ScanSummary`、`DisclosureItem` 等）。目前逐字段一致，但没有编译期核对；契约那边改了形状，这里不会自动报错。

## 验证

```sh
cd marina
npx tsc -p packages/onboarding-core/tsconfig.json
node --test "packages/onboarding-core/**/*.test.ts"
```

服务集成测试位于 `apps/server/test/onboarding.test.ts`，交互判断测试位于 `apps/web/src/features/onboarding/model.test.ts`。克隆测试使用临时本地 Git 仓库。
