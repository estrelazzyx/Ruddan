# @marina/trigger-core

定时任务、Webhook 与 PR 监视的触发源。纯逻辑：时钟、定时器、存储、托管平台的查询、启动线程的接口都由调用方注入。
运行时只依赖 Node 内置模块；`@marina/contracts` 只在类型检查时用到。

主机已接入定时任务和通用 Webhook。生产路径由 [TriggerService](../../apps/server/src/triggers/service.ts) 管理，配置与运行进度写入当前主机。见[设置、补跑和回调协议](../../apps/server/src/triggers/README.md)。下文的内存示例用于单独接入纯逻辑包。

## 导出

| 需求 | 导出 | 做什么 |
| --- | --- | --- |
| FR-ORG-05 | `parseCron`、`nextRun`、`previousRun`、`CronParseError` | 五段 cron，按给定的时区正向或反向计算运行时刻 |
| FR-ORG-05 | `Scheduler`、`computeDue`、`validateSchedule`、`fireTimesBetween` | 按间隔或 cron 调度；补跑策略；预检超时 |
| FR-ORG-06 | `evaluateWebhook`、`signWebhook`、`externalContentOf`、`createWebhookGuard` | Webhook：体积、签名、时间戳、去重、限速 |
| FR-GIT-05、G-14 | `PrWatcher`、`diffSnapshots`、`snapshotFromPullRequest`、`commentKeyOf` | PR 监视：唤醒策略、同类聚合、止损；把契约里的 `PullRequest` 转成监视用的快照 |
| FR-GIT-05、G-14 | `PrWatchLoop`、`DEFAULT_MAX_READ_FAILURES`、`DEFAULT_POLL_MS` | PR 监视的轮询循环：定时器与读 PR 的函数由调用方注入 |
| FR-PRM-10、11；DP-9；FR-ORG-08 | `buildStartRequest`、`assertHumanInitiated`、`HUMAN_ONLY_ACTIONS` | 触发器启动线程时强制监督、带来源标记、必须指明环境 |

## 几条要紧的规则

- **没有「默认本机」。** 计划与启动请求都必须显式指明环境（`environmentId`），缺了报 `missing-environment`（FR-ORG-08）。
- **由机器人、定时任务、外部触发起启动的线程固定是监督模式。** `buildStartRequest` 一律写 `mode: 'supervised'`，调用方想要的更宽的模式记在 `narrowedFrom` 里备查。
- **外部来源只作为信息。** 来自 Webhook、IM、issue、网页的请求带 `source.external: true` 与 `requiresApproval: true`。请求体只以 `ExternalContent` 的形式附带：有长度上限，永远标着 `untrusted`。
- **批准、请求修改、合并必须由人发起。** `assertHumanInitiated` 对这三类动作检查发起者，不是人就报 `needs-human`。
- **「上次运行到哪」在派发之前就记下。** 中途崩溃最多让同一次运行重做，不会跳过，也不会重复。每次运行有固定的 `runId`（`计划标识:原定时刻`），下游拿它幂等。
- **Webhook 的校验顺序**：体积 → 签名 → 时间戳 → 去重 → 限速，先撞上哪条就报哪条。没配密钥时不校验签名，结果里会标明 `signatureChecked: false`。
- **子智能体不监视 PR。** `PrWatcher.watch` 对 `isSubagent: true` 直接报 `subagent`；由父线程监视。
- **止损之后要人来复位。** 一个窗口内唤醒次数到了阈值，`poll` 聚合成一条摘要、之后不再唤醒，直到人调用 `reset`。
- **「上次运行到哪」在派发之前就记下，两轮结算不交错。** 定时结算时上一轮没跑完就跳过这一次；错过的运行由后面的结算按补跑策略处理。
- **PR 快照不完整、冲突状态未知时，下结论偏保守。** 同一个分支头上同一项检查只报一次失败（推了新提交才重新算）；冲突状态未知不下结论；
  上一份快照的评论没读全时，只有排在最前面的新评论才算新评论。契约里评论没有标识，`snapshotFromPullRequest` 用作者、位置、时间加正文的指纹拼一个稳定的键。
- **读 PR 连续失败到上限就停。** `PrWatchLoop` 默认连续 8 次（可配）就停掉这个线程的轮询并回调一次，由人复位；PR 被合并或关闭后不再轮询；止损期间不白读。

## 默认值

| 项 | 默认值 |
| --- | --- |
| 补跑策略 `misfire` | `skip`：错过的丢弃，只运行「还来得及」的那一次 |
| `graceMs`（skip 策略下多久之内还算准时） | 60 秒 |
| `catchUp` 时最多补几次 `maxCatchUp` | 3 |
| 预检超时 `precheckTimeoutMs` | 5 秒 |
| Webhook：请求体上限 | 64 KiB |
| Webhook：时间戳允许的偏差 | 5 分钟 |
| Webhook：限速 | 每个触发器每分钟 60 个 |
| Webhook：事件去重保留 | 10 分钟 |
| Webhook：附带内容的字符上限 | 8192 |
| PR 监视：一个窗口内最多唤醒 | 6 次 |
| PR 监视：止损的窗口 | 1 小时 |
| PR 监视：同类事件聚合的时间 | 60 秒 |
| PR 监视：仅评论类事件要不要唤醒 | 不要 |
| PR 监视：读 PR 连续失败多少次就停 | 8 次 |
| PR 监视：轮询间隔（`PrWatchLoop.start` 的默认值） | 60 秒 |

## cron 支持的范围

五段：分、时、日、月、周。每段支持 `*`、单个值、列表、范围、步进，另有 `@hourly`、`@daily`、`@weekly`、`@monthly`、`@yearly`（以及 `@midnight`、`@annually`）。
周字段里 7 也是周日。日和周都写了具体值时，任意一个匹配即可。

- 不支持：秒字段、`JAN` `MON` 这类名字、`?`、`L`、`W`、`#`。
- 按给定时区计算，不依赖本机时区。夏令时跳过去的时刻不运行；拨回来重复的时刻只运行一次（取哪一个没有特别约定）。
- 五年之内都没有下一次时 `nextRun` 返回 `null`。
- 报错带 `field`（第几段）和 `column`（在表达式里的列）。

## 接线

- **定时任务**：`new Scheduler({ state, precheck, onDue, onCancelled, onError })`，`add(schedule)` 之后 `start()`，关服务时 `stop()`。
  `state` 一定要换成持久化的实现（`getLastRun` / `setLastRun`）。`onDue(run, schedule)` 里用 `buildStartRequest({ prompt, environmentId, origin: 'schedule', triggerId: run.runId })` 去建线程。
- **Webhook**：HTTP 层收到请求后 `evaluateWebhook(trigger, { headers, body }, { seen, rate, now })`，通过后把 `verdict.content` 作为 `externalContent` 交给 `buildStartRequest`。`seen` 与 `rate` 换成持久化的实现；`createWebhookGuard` 只是带内存状态的现成判定器。
- **PR 监视**：
  ```ts
  import { PrWatcher, PrWatchLoop } from '@marina/trigger-core';

  const watcher = new PrWatcher({ policy });            // 止损阈值
  const loop = new PrWatchLoop({
    watcher,
    fetchPr: (pr) => readPr(pr),                        // 服务端现成的函数
    onWake: (wake, pr) => { /* 往线程里发一条消息，或把等待中的线程唤醒 */ },
    onStalled: ({ threadId }) => { /* 读失败到了上限：在界面上说明，等人复位 */ },
  });
  loop.watch({ threadId, isSubagent: false, pr });      // 线程开始盯一个 PR（先同步一次拿到快照）
  loop.start();                                        // 默认每 60 秒轮询；也可以自己按节奏调 loop.tick()
  ```
  `watch` 时建立基线；之后每轮 `loop.tick()` 逐个读 PR、交给 `watcher.poll` 比较，把该唤醒的交给 `onWake`。
  `fetchPr` 直接接服务端的 `readPr`，不用自己转换快照。
- **止损与读失败的复位**：界面上由人触发 `loop.retry(threadId, { kind: 'human', deviceId })`（它会调 `watcher.reset`）。

## 已知限制

- **调度器的默认状态在内存里。** 重启后「上次运行到哪」丢失：`skip` 策略会漏掉停机期间错过的运行，`catchUp` 会把启动时刻之后的运行重新补一遍。生产环境必须用持久化的 `ScheduleStateStore`。
- **`tick` 逐个计划、逐次运行串行处理**，一次 `onDue` 慢会拖住后面的（定时结算时会跳过与它重叠的那一轮）。
- **Webhook 的限速按触发器计**，不看来源地址。内存版的去重记录过了保留期会清理，但只在 `has` 时顺手做，而且要攒到一千条以上。
- **Webhook 不配密钥时等于不校验来源**，只有去重、体积和限速。签名与时间戳的检查只在配了密钥时才做。
- **契约的 PR 快照里没有「必需检查」标记，也没有单独的评审。** 所以从 `snapshotFromPullRequest` 得到的快照不会产生「必需检查通过」与「有新评审」这两类事件；
  评论（含评审正文）按评论类的策略处理。托管平台接口那边能拿到这些信息时，可以自己构造带 `required` 与 `reviews` 的 `PrSnapshot`。
- **PR 监视的状态在内存里**，重启后要重新 `watch`。一个线程同一时间只监视一个 PR。
- **同类聚合靠轮询推动**：事件要等下一次轮询、且攒够聚合时间才发出，轮询间隔比聚合时间长得多的会更晚唤醒。
- **基线在 `watch` 的那一刻建立**，登记之前 PR 上发生的事件看不到。
- **评论只留最新 50 条的 PR**：比这更早的旧评论以后不会再被当成新评论；新评论排在最前面，仍然认得出来。
- **`PrWatchLoop` 不做退避**：读失败就按原来的间隔再读，到了上限停。它也不会在唤醒之后替调用方发任何东西。
- **只认一种 Webhook 签名格式**（Ruddan 自己的 `HMAC-SHA256(时间戳.请求体)`）。GitHub、GitLab 等平台各自的签名格式要由适配层转换，或另外加校验函数。

## 验证

```sh
cd marina
npx tsc -p packages/trigger-core/tsconfig.json
node --test "packages/trigger-core/**/*.test.ts"
```

2026-12-13 实测：类型检查 0 个错误，42 个测试连跑三遍全部通过（cron 5、调度 7、定时结算与去重清理 3、Webhook 6、PR 监视 7、契约适配 3、轮询循环 7、派发 4）。
时区与夏令时的用例覆盖了 `Asia/Shanghai`、`America/New_York`。`snapshotFromPullRequest` 对照的是 2026-12-13 的契约与 `apps/server/src/pr-status.ts`，没有对真实的托管平台跑过。
