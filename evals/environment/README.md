# 主机设置与工作树验收

在仓库根目录使用 Node.js 24、Git 和 Chrome 或 Chromium。浏览器不在默认路径时可通过环境变量 CHROME_BIN 指定。先安装锁定依赖并构建 Web。

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
node scripts/postinstall.mjs
npm run build:web
node evals/environment/settings.mjs
node evals/environment/remote-terminal.mjs
~~~

脚本使用独立的浏览器配置、临时 SQLite 数据库、本机随机端口和临时 Git 仓库。无需登录，也不调用用户的智能体程序、包管理器或系统电源助手。安装场景用项目中声明的本地 Node.js 小程序，等待测试给出文件信号。清理场景只移除这次运行创建的工作树。

| 只跑一组 | 核对内容 |
| --- | --- |
| --power-only | 中文与英文，375 像素触屏和 1280 像素桌面，开关持久化、掉电释放、重新接电和关闭 |
| --retention-only | 默认 30 天、配置 2 天、归档后取消、到期前后、未合并分支保留、合并后移除、历史可读 |
| --install-only | 取消、旧配置拒绝、逐参数批准和撤回、发送前再核对、安装等待、保留草稿和手动重试 |
| --checkpoints-only | 隐藏 Git 引用被锁住时暂停排队，解除后只补存一次，三文件检查点、草稿、分支及驱动能力提示 |

将表中的选项追加到脚本命令末尾。运行配套的服务端回归可以核对后台恢复、权限和并发状态。

单独的 `remote-terminal.mjs` 经回环网关配对，使用临时目录中的真实 `/bin/sh` 和同一线程里独立的回显程序 PTY。在 375 像素 Chrome 触屏模拟中，先延迟首次会话列表并点刷新，检查只打开一个 Shell，随后结束它，验证刷新不会重启已结束的 Shell。再手动新建，核对直接输入、单键和中文组合输入，断开连接后检查两边的输出能分别追回、离线输入不会重放。收起面板后仍可继续，设备撤销后只读身份不能打开终端。最后关闭本次创建的会话和宿主。结果不代表真实手机键盘或公网延迟。

~~~sh
node --test apps/server/test/keep-awake.test.ts apps/server/test/notifications.test.ts
node --test apps/server/test/worktree-*.test.ts apps/server/src/workspace/*.test.ts
node --test apps/server/test/checkpoint-retry.test.ts apps/server/test/verification-live.test.ts
~~~

## 主机电源

开关默认关闭。只有启用且服务已开始监听时才请求主机保持唤醒。关闭开关或服务时释放请求。主机不可用时显示对应原因，系统助手未能启动时默认一分钟后重试。

- macOS 以服务进程号调用系统 caffeinate。参数 -s 让系统限定供电条件，-w 绑定主机进程。界面只表示已发出仅接电时生效的请求，不声称已检测到接电。[caffeinate 手册](https://manp.gs/mac/8/caffeinate)
- Linux 读取系统电源设备，忽略外设，优先识别电池放电。无可用设备条目时尝试 [systemd-ac-power](https://www.freedesktop.org/software/systemd/man/latest/systemd-ac-power.html)。只有检测为接电才启动 [systemd-inhibit](https://www.freedesktop.org/software/systemd/man/latest/systemd-inhibit.html) 的 idle 抑制锁。收到锁内进程的应答后才显示生效。默认每 5 秒检查供电，电池供电或未知时释放。
- Windows 由独立 PowerShell 进程运行固定的 C# 助手，读取 [SYSTEM_POWER_STATUS](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-system_power_status) 的 ACLineStatus。接电时用 [SetThreadExecutionState](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate) 请求系统继续运行，未请求显示器常亮。助手监视服务进程并在结束时释放请求。

这些是防止空闲休眠的请求。测试中的电源读数和系统助手均为替身，不修改运行测试机器的电源设置。仍需在真实系统上检查接电、拔电、系统策略、手动休眠和服务终止后的实际表现。

## 工作树与检查点

- 仅本机可查询安装参数、批准、单独撤回或确认清理。已配对设备可按自身权限发送消息。安装前仍需项目的准确命令获得本机批准。服务停止时仅结束自己启动的安装。恢复时只检查旧进程是否还在，不向持久化的进程号发送终止信号。
- 归档计划按服务端时间计算。可控时钟仅用来跳到保留期边界。Git 合并、状态检查和移除都在真实的临时仓库中完成。取消归档、切换规则或核对到新提交时，原计划失效。被占用、有改动、被锁定、身份不明或存在未补存检查点时保留目录。
- 保存失败不会产生完成事件。点击重试会保存当下文件，保留上一回合原有结果，随后恢复仍在队列中的消息。若不再需要继续，可先取消排队。补存流程不会重放原任务。
- 支持对话回滚的前提由驱动声明。工作区层测试覆盖三文件恢复和先保存备份。浏览器测试使用不支持回滚的驱动，验证只展示检查点列表，不宣称正式驱动已支持回退对话。
