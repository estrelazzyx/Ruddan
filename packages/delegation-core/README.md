# @marina/delegation-core

委派、任务语义、环境链接与竞速的纯逻辑。不启动进程、不碰数据库、不开网络连接；启动、退出证据、时钟、存储、上线事件都由调用方注入。
运行时只依赖 Node 内置模块；`@marina/contracts` 只在类型检查时用到。

[主机服务](../../apps/server/src/delegation/)已接入同一主机上的任务委派、子对话消息、失败熔断、停止和结果核实。在对话输入框输入 `/delegate` 打开[协作面板](../../apps/web/src/features/threads/delegation/)。任务和每次尝试分开记录，进度与结果按编号跳转。打开「对话 → [看板](../../apps/web/src/features/threads/list/ThreadBoard.tsx)」或用 `/board`，可以从子对话卡片返回父对话。看板的[列与手动位置](../../apps/server/src/threads/board.ts)由同一主机保存。

委派表单可在支持的模型右侧选推理强度。新任务默认沿用可用的父对话模型，强度由你另选，未选择时使用程序默认值。任务卡片和「尝试记录」会保留创建时的设置。重试前主机会重新检查模型和强度，如果条件已变就提示重新选择，不会擅自改用其他档位。可用[命令行](../../apps/cli/README.md#委派与协作)查询同一条记录。[委派配置测试](../../apps/server/test/delegation-effort.test.ts)核对同名任务、重启和实际交给驱动的参数。

[真实服务与测试驱动的联测](../../apps/server/test/delegation-live.test.ts)覆盖持久状态、权限、停止与恢复。另有[浏览器验收](../../tests/e2e/thread-delegation.mjs)。下表还包含独立的环境选择、离线队列、迁移与竞速算法，当前对话面板不提供跨主机自动派活。

## 在同一项目比较多个方案

打开有提交记录的 Git 仓库根目录，在项目主对话里输入 `/race`，也可以打开「子对话 → 多方案竞速」。配对控制设备可以发起竞速，只读设备可以看结果。单对话访客没有此入口。发布和取消发布确认都在本机进行。

1. 填写一次任务，选 2 至 4 个不同的智能体或模型。核对项目、账号、模型与预计启动的对话数量后确认。每个候选都会消耗自己的额度。
2. 主机先确定同一个 Git 提交，再为各候选建立独立工作树。项目设置了工作树起点时使用该起点，否则使用当前主对话的 HEAD。主对话未提交的文件修改不会随任务复制。候选均在监督模式下执行。
3. 在「相对共同起点的改动」里选文件和对照方案，逐项比较新增、删除、重命名和正文。对比包含候选回合结束时已提交和未提交的改动。快照核对只说明版本匹配，项目测试结果需要另行确认。
4. 等所有候选结束，选择一个可发布的方案。点「核对分支与保存位置」查看确切提交和目标。默认「确认保存到本机」只新建 `ruddan/race-<竞速编号>` 分支，不改动当前分支。若要推送，先明确选择已配置的远端，核对目的地和钩子，再点「确认保存并推送」。仅创建同名新分支，已有分支会保留。
5. 预览两分钟有效。取消、重启或版本变化后需重新核对。若本地已保存而推送结果不明确，请先核对远端，系统不会自动补推。候选继续对话后，后续回合不会替换本次竞速交付的版本。

[竞速服务](../../apps/server/src/race/)负责保存每场竞速与具体尝试的关联。详见[正式接口联测](../../apps/server/test/race-integration.test.ts)和[发布与恢复用例](../../apps/server/test/race-publish.test.ts)。

## 在另一台已配对的主机上委派

1. 在主环境打开普通对话，进入「工作区工具 → 子对话」，或输入 `/delegate`。两端都要有控制权限，目标需要支持跨环境委派。
2. 选择执行环境、目标上已登记的项目及一个已有的普通对话。新建的子对话挂在目标对话下。核对主机地址、目录、目标对话、模型和任务内容，再点「确认并委派」。默认使用目标项目根目录，也可以选择在目标新建独立工作树。
3. 在来源对话的「跨环境委派」里点「核对目标状态」。点「查看子对话」可以直接前往目标环境。完成后由人确认，来源只保存关联标识、时间与核对结论，原文和结果留在目标环境。查看原结果仍需相应权限。
4. 在有跨环境委派的主对话点「停止」。默认焦点在「取消」。选择「仅停止来源」会中断当前对话和同机子任务，跨环境部分只在来源记录停止请求，不读取目标。
5. 需要一起停止时，点「核对其他环境的任务」，核对来源、目标名称与地址、任务标题和编号，再点「确认同时停止」。浏览器收到来源回执后会重新核对，只向仍匹配的原任务第 1 次尝试发送停止请求。断线、撤销授权或换成新尝试时不会补发。目标上的后续重试由目标单独管理。
6. 请求受理后，回到「跨环境委派」点「核对目标状态」，确认退出后再记录结论。无法核对的目标可能仍在运行。恢复连接后，如原尝试仍在运行，可单独点「停止第 1 次尝试」并确认。
7. 若目标尚未收到请求，可在核对后撤回。目标保留撤回记录以拒绝迟到的原请求。重连不会自动发送任务或停止指令。需要单独给离线主机排队新对话时，请用「工具 → 跨环境派活」。

配对权限由浏览器分别使用。来源服务没有目标主机的登录信息，也不能代替设备在后台停止远端进程。提交只带明确填写的任务与执行选项，不附带来源对话、文件或历史。任务需使用监督模式。详见[同机停止与恢复](../../apps/server/test/delegation-stop-recovery.test.ts)、[跨主机服务端复验](../../apps/server/test/delegation-links.test.ts)和[双环境浏览器验收](../../tests/e2e/linked-delegation.mjs)。

## 导出

| 需求 | 导出 | 做什么 |
| --- | --- | --- |
| FR-ORG-10、DP-10 | `TaskLedger`、`TaskError`、`CompletionInbox`、`isExitEvidence`、`BREAKER_THRESHOLD` | 任务与尝试分开记；完成消息恰好一次；熔断；可证明的停止 |
| FR-ORG-11 | `Mailboxes` | 协调者与工作者之间用邮箱加唤醒，不轮询 |
| FR-ORG-01、02、03 | `planDelegation`、`DelegationTree`、`decideApproval`、`MODE_LADDER`、`stricter` | 委派计划、线程的归属关系、权限上限、工作者的审批规则 |
| FR-ENV-08、09；FR-ORG-15 | `EnvironmentLinks`、`pickHost`、`OfflineDispatcher`、`OFFLINE_REPLY` | 环境链接与权限上限、选主机、离线派活即时回复 |
| FR-THR-09、G-12 | `planThreadMigration`、`MIGRATION_REQUIREMENT_TEXT`、`formatBytes` | 线程搬到另一个已链接的环境之前的计划：会保留什么、会丢失什么、什么留在原机 |
| FR-PRV-17、G-07 | `AdmissionController`、`describeHolding` | 按提供方实例限制并发回合；超出的排队并说明原因；与额度受限联动 |
| FR-ORG-12 | `planRace`、`compareRace`、`chooseRaceWinner`、`assertCanPublish`、`formatRaceSummary`、`DEFAULT_RACE_LIMITS`、`RaceError` | 竞速：同一个任务交给几个不同的智能体，按证据比较，发布胜出者；分不出高下交给人 |

## 几条要紧的规则

- **停止只认肯定的退出证据。** `confirmStopped` 没有证据直接报 `proof-required`：沉默、超时、没收到退出信号都不能证明进程已经退出。
  拿不到证据的任务用 `markUnknown` 标成「状态未知」，`reclaimable` 对它返回 `false`，只有人能用 `resolveUnknown(taskId, 人, …)` 了结。
- **熔断要人来复位。** 同一任务连续 3 次启动失败（`markStartFailed`）进入 `circuitOpen`，之后 `requestStart` 被拒绝；`resetBreaker` 只接受人。
- **「启动成功」要有真实信号。** `markStarted` 表示拿到了提供方「回合已开始」之类的信号，连续失败的计数在这里才清零。
- **完成消息恰好一次。** `complete` 把 `{ taskId, attemptId }` 放进待确认队列；`unackedCompletions` 取出来投递，下游用 `CompletionInbox.apply` 按这对标识去重，投递成功后 `ackCompletion`。
- **邮箱加唤醒。** 同一个收件人在它取信之前只唤醒一次。发给终端型智能体的信只留在邮箱里，不唤醒它：唤醒一个终端型智能体就等于替它打字。
- **子智能体的权限不高于父线程。** `planDelegation` 取父线程的模式与环境链接级别里更严的那个。`DelegationTree.tighten` 把一个线程及其全部后代收严，只收不放。
- **停止会传下去。** `stopPlan` 把被委派的子任务排在前面，最深的先停，最后才是发起停止的线程；每一项都要拿到退出证据才算停了。
- **原生子智能体是只读镜像。** 发给它的消息由 `routeMessage` 改投父线程。
- **工作者的权限提示默认只能由人批准。** `decideApproval` 的发起者不是人时返回 `worker-needs-human`，包括协调者智能体自己。
- **离线派活不静默排队。** `OfflineDispatcher.dispatch` 在目标离线时立刻返回「该环境离线，任务已排队」（`OFFLINE_REPLY`）和可选的其他环境。
- **触发器没有「默认本机」。** `planDelegation` 派到另一台机器时必须指明环境，且两个环境之间要有链接。
- **迁移前先出计划，由用户确认。** `planThreadMigration` 是纯函数，只出计划、不搬任何东西，`needsConfirmation` 永远是 `true`。规则：
  - 两个环境之间必须有**从所在环境到目标环境**的链接，方向反了不算；本来就在目标环境上的没有可搬的东西。
  - 没推送的提交加未提交的改动超过体积上限时，先要求推送分支（`requirements` 里有 `push-branch`）；未提交的改动本身就超过上限的搬不了（`too-large`）。
  - 游离头指针搬不了（`detached-head`）：提交没有分支可以跟着走。
  - 被忽略的文件、本机的暂存、工作树目录留在原机（`staysBehind`），文件名列出来，让人知道到了那边要自己重建什么。
  - 对话上下文要两边的提供方都支持恢复才带得过去，否则如实列在 `lost` 里；还在跑的后台任务会停，要先停掉。
- **并发按实例算，排队要说明原因。** `AdmissionController` 让每个提供方实例最多同时跑几个回合，超出的按先后排队。
  实例处于「额度受限」期间一个都不放行（正在跑的不受影响），解除之后按先后补上、能放几个放几个。
  调低上限不打断在跑的，只是不再放新的。没放行时 `describeHolding` 给出界面上可以直接显示的一句话。
- **竞速只能由人发起。** `planRace` 的 `requestedBy` 不是人时直接报 `needs-human`，不再看别的条件：同一个任务跑几遍，额度就花几倍。
- **同一场竞速里，任务、起点、模式对所有车道一字不差。** 提示词取自同一份；起点写明分支名和那一次的提交号；每条车道各用一个工作树；模式一律监督，或者由人指定得更宽，但不比发起它的线程宽。
  同一个驱动、同一个模型出现两次不算「不同的智能体」，报 `duplicate-contestant`。
- **尺子开跑之前定好。** 计划里的检查清单（`checks`，省略时都是必需的）是比较时唯一看的东西；跑完再往里加检查等于换了一把尺子，要重新出计划。
- **比较只认调用方自己跑出来的结果。** `LaneOutcome` 里的检查结果和改动统计必须由调用方在那条车道的分支上查出来、跑出来；智能体说「都过了」不算数。
  没有必需的检查时不排名次；几条车道分不出高下时交给人来挑，不按改动大小替人决定（除非明确传 `tieBreak: 'smallest-diff'`，而且最小的是唯一的）。
- **发布的就是比较过的那一份。** `assertCanPublish` 要求由人发起、胜出者已定、分支头和比较时是同一个提交。人可以不采纳自动判定的胜出者（`chooseRaceWinner`）；
  要选一条不能发布的（必需的检查没过、改动超限）得明确写 `override: true`，并且记在判定里。没跑完的车道怎样都不能选。

## 运行模式

模式有哪些取值以 `@marina/contracts` 的 `PermissionMode` 为准。宽严次序只在这里有（`MODE_LADDER`，从严到宽）：
契约新增一个模式而次序表没排进去时，类型检查不过。`modeRank` 越小越严，`stricter` 取更严的那个。

## 接线

```ts
import { TaskLedger, DelegationTree, EnvironmentLinks, Mailboxes, decideApproval } from '@marina/delegation-core';

const ledger = new TaskLedger({ now: Date.now });
const tree = new DelegationTree();
const links = new EnvironmentLinks();
const mail = new Mailboxes({ wake: (id) => runner.wake(id), isTerminalAgent: (id) => registry.isTerminal(id) });
```

1. **启动**：`ledger.create` → `requestStart`（返回一次尝试）→ 调用方真正去启动 → 拿到开始的信号后 `markStarted`，启动失败 `markStartFailed`。
2. **停止**：`requestStop` 只表示「想停」。调用方去停，进程结束时 `confirmStopped(taskId, attemptId, { kind: 'exited', code })`；等不到证据就 `markUnknown`，交给人。
3. **完成**：`complete` 之后把 `unackedCompletions()` 投递给下游，下游用 `CompletionInbox` 去重，成功后 `ackCompletion`。
4. **持久化**：每次状态变化后把 `ledger.snapshot()` 存库，启动时 `restore`。待确认的完成消息也在快照里。
5. **线程登记**：建线程时 `tree.add({ threadId, parentThreadId, kind, taskId, mode })`，父线程必须先登记。`thread.setMode` 收严时调 `tree.tighten`，返回的节点逐个更新。
6. **环境链接**：用户在设置里建链接时 `links.link({ from, to, level })`；`planDelegation` 的 `context.linkLevel` 传 `(from, to) => links.level(from, to)`。
7. **迁移线程**：用户选「搬到另一个环境」时，用 git 的现状（分支、没推送的提交、未提交与被忽略的文件、暂存）组成 `MigrationSource`，
   调 `planThreadMigration(source, target, { maxBytes, link })`，把 `preserved`、`lost`、`staysBehind` 给用户看；用户确认、且 `blockers` 为空之后，才由调用方去打包、传输、在目标环境落地。
8. **限制并发**：每个回合开始前 `gates.acquire({ threadId, instanceId })`。放行才启动；不放行就把线程标成排队中，原因用 `describeHolding(结果)`。
   回合结束调 `release`，实例的额度用尽时调 `markRateLimited(instanceId, 预计恢复的时刻)`、恢复时再调一次（传 `null`）。
   `release`、`drain`、`setLimit`、`markRateLimited`、`forget` 都会返回「现在可以启动的回合」，拿到就逐个启动。
9. **竞速**：用户选好几个不同的智能体和要跑的检查之后 `planRace({ raceId, project, environmentId, title, prompt, base, contestants, checks, requestedBy, parentMode })`。
   给每条车道建线程和工作树，**都从 `plan.base.sha` 这一个提交建**（内核的 `createWorktree` 按传入的 `config.worktree.from` 定起点，建车道时把它设成这个提交号即可；按配置里的分支名建的话，几条车道建的时间不同，起点就可能不同），
   提示词用 `lane.prompt`，模式用 `lane.mode`。各条车道跑完后，在那条车道的分支上查出改动统计、逐项跑计划里的检查，组成 `LaneOutcome` 交给 `compareRace(plan, outcomes)`。
   `needsHuman` 为真时，把 `formatRaceSummary(verdict)` 和各条车道的 diff 给人看，人用 `chooseRaceWinner(verdict, laneId, 人, …)` 定。
   定了之后 `assertCanPublish({ requestedBy, verdict, currentHeadSha })`，通过再走胜出车道原来的发布流程（`git.publishPlan`、`git.push`、`git.createPr`）。
   落选的车道停掉线程；工作树的清理（`git.cleanupWorktree`）由人来做。

## 已知限制

- `TaskLedger` 与 `OfflineDispatcher` 支持 `snapshot()` 和 `restore()`，快照由调用方保存。恢复派活队列时重新核对目标与权限。`Mailboxes`、`DelegationTree`、`EnvironmentLinks` 的内存状态和 `AdmissionController` 的并发记账由调用方重建。实际服务的任务、尝试、信件与跨环境关联均使用主机数据库。独立的浏览器派活队列按配对授权保存，临时连接只在内存中保留。
- **邮箱没有上限，也不过期**：信在取走之前一直留着。
- **邮箱的默认消息标识是进程内自增的**，重启后会重复；跨重启需要调用方注入 `newId`。`planDelegation` 的默认标识是随机的，不受影响。
- **`DelegationTree` 没有删除节点的接口**，进程运行期间只增不减。
- **`planDelegation` 信任调用方给的 `parentMode`**，不自己去读线程当前的模式。
- **链接是有向的**（从 `from` 到 `to`），反向要另外建一条；同一个 `id` 重复 `link` 会覆盖前一条。
- **`OfflineDispatcher` 的队列没有过期时间。** 环境恢复在线后 `release` 把请求交给调用方，补发失败不会自动重新排队。
- **和 `trigger-core`、`im-gateway` 之间没有共享类型。** 它们的来源标记字段形状相近，接线时要手工对齐。
- **迁移计划信调用方给的数字。** 这里不跑 git：没推送的提交有几个、未提交的改动多大、哪些文件被忽略，都要调用方先查好传进来；传错了计划就错了。
  计划也不管怎么搬：打包、传输、冲突处理、目标环境落地都不在这个包里。
- **并发记账按实例各算各的**：同一个线程在两个实例上各排一次队，位置互不相干。「预计恢复的时刻」显示的是服务端所在机器的本地时间。
- **竞速这里不建工作树、不起线程、不跑检查、不推送、不清理。** 这些全是调用方的；`LaneOutcome` 的数字也是调用方给的，给错了判定就错了。
- **竞速没有状态。** 计划和判定都是值，这个包不记「哪场竞速进行到哪」；重启后要靠调用方自己存着的计划和结果重新比较。
- **竞速的排名只按「非必需的检查没过几项」。** 不评估改动的质量，也不看谁更快、更省；分不出高下就交给人。`smallest-diff` 只是个可选的分法，改动小不等于更好。
  改动超过上限（默认 512 KiB）的车道不能发布；人可以越过，但那样就没法逐项比较了。
- **落选车道的清理是破坏性操作**，这个包不替人做，也不记哪些车道已经清理过。

## 验证

```sh
cd marina
npx tsc -p packages/delegation-core/tsconfig.json
node --test "packages/delegation-core/**/*.test.ts"
```

2026-12-13 实测：类型检查 0 个错误，46 个测试连跑三遍全部通过（任务 6、委派 5、环境链接与离线派活 3、邮箱 3、迁移计划 8、并发回合 8、竞速 13）。
竞速没有真的让几个智能体跑过同一个任务，用例里的结果都是手写的。
