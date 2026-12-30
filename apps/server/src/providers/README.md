# providers/ — 提供方实例与设置（A9）

对应需求：FR-PRV-03、10、14、16、17；FR-INS-08（逐个覆盖程序路径）。接法见 `index.ts` 顶部的说明与协同板第 12 节。

| 文件 | 内容 |
| --- | --- |
| `instances.ts` | `ProviderInstances`（实例的登记表；每个实例记下自己运行哪个程序）、`TurnSlots`（每个实例自己的并发计数）、`validateInstance`、`registeredAgentPrograms`（从实例导出程序名单） |
| `policy.ts` | 环境变量白名单、凭据样的变量名与参数的识别、跳过审批参数的识别 |
| `launch.ts` | `buildLaunchPlan`：由实例、程序路径、探测结果组出命令、环境变量与 `stdinConfig` |
| `probe.ts` | 版本与参数支持探测，按实例缓存；`selectArgs` 按版本挑参数 |
| `overrides.ts` | `BinaryOverrides`（用户逐个指定的程序路径）、`resolveBinary`（找程序并说明来源） |
| `acp-registry.ts` | 与 `@marina/acp-registry` 的接缝：用这里同一份启动策略建注册表实例；把注册表智能体登记成驱动为 acp 的实例；找它的程序 |
| `turn-gate.ts` | `TurnGate`：每个实例自己的回合闸门——限并发、排队、说明原因、与额度受限联动（FR-PRV-17） |

## ACP 注册表怎么接进来（FR-PRV-09、15）

注册表本身在 `packages/acp-registry/`（看目录、核对 SHA-256 后安装、第三方代码提示与确认、管理员禁用）。它和这个模块之间只隔着 `acp-registry.ts`，那一层不新增规则：

1. 启动时 `createAcpRegistry({ db, dataDir, policy: { registryAgentsEnabled }, … })`。它用的启动策略就是这里的 `policy.ts`，所以注册表条目不能借参数或环境变量塞进密钥，也不能预填跳过审批的参数。`policy.registryAgentsEnabled()` 每次现问，管理员改了立即生效。
2. 用户选定一个智能体：二进制分发走 `previewInstall()` → 给人看 `notice`（“这是第三方代码”）→ `install(id, { confirmToken })`；包管理器分发走 `packageRecipe()`，Ruddan 不替用户跑包管理器。
3. `registerAgentProvider({ instances }, launchSpec 或 packageRecipe)` 把它登记成一个 `driverId` 为 `acp` 的实例（程序记在实例的 `program` 上），照旧过 `validateInstance`。**用户自定义的本地 ACP 命令不用走注册表**：直接 `instances.create({ driverId: 'acp', args, env, … })` 就是。
4. 新建线程时 `resolveAgentProgram(program, …)` 找程序（装好的是绝对路径；`npx`、`uvx` 去 PATH 上找，设置里的路径覆盖照样生效），再 `buildLaunchPlan()`，得到的 `command` 与 `env` 原样交给 ACP 驱动。

**给终端宿主**（FR-TRM-06）：判断“用户终端里的前台进程是不是智能体的程序”时，名单用 `registeredAgentPrograms(instances)`——取自登记过的实例的 `program`（只取最后一段名字，去重、排好序），不写死任何厂商名。用 `node xxx.js` 方式运行的程序，进程名是 `node`，这个办法认不出来；一个实例都没登记时返回空数组。

**没有做的**：没有对真实的注册表跑过（目录的形状照公布格式与标杆仓库的校验写，标了“近似”）；下载前会核对域名解析结果，但下载时还会再解析一次，挡不住 DNS 重绑定；只支持 tar 与 tar.gz，不支持 zip；Windows 上没有验证。

守住的几条线：

- **实例之间不共享可变状态**：设置、数据目录、并发计数、探测缓存都按实例各存各的。
- **实例没登记的凭据不流进子进程**：环境变量按白名单继承，服务进程碰巧带着的 API key、令牌一律不带。
- **密钥不进命令行参数**：值不落库；驱动声明能从标准输入读配置时走 `stdinConfig`，否则只能经环境变量交给官方程序。
- **实例的默认参数里不能有跳过审批的参数**：新线程默认监督。

## 并发上限与排队（FR-PRV-17）

`new TurnGate({ now?, defaultHoldMs? })`，每个实例一个闸门，互不影响：

1. 回合开始前 `turnGate.acquire(instance, threadId)`。`granted: true` 就是拿到了名额；没拿到时线程已经排进这个实例的队列，`wait` 是给界面看的原因——`kind: 'capacity'`（上限、进行中几个、排第几）或 `kind: 'rateLimited'`（带提供方给的恢复时间 `resetAt`，没给就是 null）。**没拿到就先别把消息交给驱动**：可以压在 `apps/server/src/threads/` 的追问队列上（`threads.queue.hold` / `release`），线程上写明在等什么。
2. 回合结束 `release(instanceId)`，然后 `settle(instance)`：返回现在可以启动的线程，按先来后到、放到上限为止。调用方要为它们真正启动回合；启动不了的就替它 `release`，否则名额会一直被占着。
3. 收到驱动的 `rateLimited` 事件：`noteRateLimited(instanceId, resetAt)`。此后哪怕有空位也不启动新回合（再往正被限流的提供方里塞回合，只会多几个失败的回合）。已经因为并发满在排队的线程，原因跟着变成额度受限（`waitReason` 现问现答）。给了恢复时间就按到那个时间；没给先按住 `defaultHoldMs`（默认 60 秒）。这个实例上有回合正常结束就 `clearRateLimited(instanceId)`，提前解除。
4. 排队中的线程被停止、归档：`cancel(instanceId, threadId)`。`status(instanceId)` 给设置与界面看。

它不做定时器，状态只在内存里：到点该不该解除，等调用方来问的时候按时钟判断；服务重启后提供方会话都不在了，计数与队列也该从零开始。

还没解决的：

- 「未登录」目前没有办法被动探测（判断它要么读官方程序的凭据文件，要么真的发一次请求）。
- Windows 还没验证：环境变量白名单目前只有 POSIX 的那一组。
