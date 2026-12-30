# 线程等待与提醒

`ThreadWaits` 在编排器中持有 `WakeManager`。等待到期会恢复原状态，并把提醒放进收件箱，草稿保留在输入框。服务不会因此启动智能体或发送消息。

## 从界面到主机

- 在线程详情的「更多」里设置等待。定时使用主机时间，依赖只能选同一台主机的其他线程。取消等待会恢复之前的审查状态。
- `thread.wait` 带上 `expectedLastSeq` 和 `source`。主机会拒绝过期页面、循环依赖和仍在处理工作或审批的线程。取消时传 `source: null`。
- 审批和提问由原请求唤醒。没有来源的等待持续十分钟后，收件箱会新增一条待办。提前绑定来源可避免升级。
- 仍有开放的 PR 或运行中的子智能体时，依赖方继续等待。依赖完成后发送一次提醒。如果目标归档、失败或中断，则提示核对结果。

## 实现与验证

| 模块 | 责任 |
| --- | --- |
| [runtime.ts](runtime.ts) | 处理命令、线程和 PR 事件，在同一事务中写入提醒与线程状态，提交后通知客户端 |
| [restore.ts](restore.ts) | 恢复之前的状态。旧的验证证据已经过期时，保留过期标记 |
| [waiting.ts](waiting.ts) | 持久化来源与升级记录，安排计时，重启时重新核对过期的等待 |
| [completion.ts](completion.ts) | 跟踪阻止依赖完成的 PR 和子智能体 |

在仓库根目录运行以下命令，可复测 FR-INB-10 的计时、恢复和依赖处理。浏览器用例需要先运行 `npm run build:web`。

```sh
node --test apps/server/src/wake/wake.test.ts apps/server/test/thread-waits*.test.ts
node --test evals/providers/background-browser.mjs
```
