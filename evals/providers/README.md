# 提供方实例与协议验收

在仓库根目录使用 Node.js 24。需要已安装项目依赖，浏览器验收还需要本机 Chrome 或 Chromium。浏览器不在常用位置时设置 `CHROME_BIN`。

## 日常回归

```sh
node --test apps/server/test/provider-instances.test.ts apps/server/test/provider-scheduling.test.ts apps/server/test/provider-entry.test.ts
node --test packages/provider-claude/src/*.test.ts packages/provider-codex/src/*.test.ts
node --test apps/server/test/checkpoint-restore.test.ts apps/server/src/workspace/checkpoints.test.ts
node --test apps/server/test/provider-switch.test.ts apps/server/src/handoff/*.test.ts
node --test apps/server/test/model-effort.test.ts apps/server/test/verification-live.test.ts packages/review-core/src/evidence.test.ts
npm run build:web
node --test evals/providers/profile-browser.mjs
node --test evals/providers/agent-journey.mjs apps/server/test/im-accounts.test.ts
node --test --test-concurrency=1 evals/providers/delegation-workspace.mjs apps/server/test/delegation-workspace.test.ts
node --test --test-concurrency=1 evals/providers/delegation-pr-watch.mjs apps/server/test/pr-watch-delegation.test.ts apps/server/test/pr-watch.test.ts apps/server/test/pr-watch-flow.test.ts
node --test evals/providers/restore-browser.mjs
node --test evals/providers/switch-browser.mjs
node --test evals/providers/model-browser.mjs
node --test evals/providers/verification-browser.mjs
node --test evals/providers/navigation-browser.mjs
node --test --test-concurrency=1 evals/providers/git-preferences-browser.mjs
node --test evals/providers/background-browser.mjs
node --test --test-concurrency=1 evals/providers/work-browser.mjs evals/providers/settings-browser.mjs evals/providers/bots-browser.mjs
node --test --test-concurrency=1 apps/server/test/work-mode.test.ts apps/server/test/delegation-live.test.ts apps/server/test/im-live.test.ts
```

账号与机器人联测在两个本机窗口从头创建个人实例和机器人，检查旧编辑页冲突、所选账号名称、实际启动目录与模型强度、重复派活和审批、暂停后改名与再次启用。平台使用注入的模拟出口，回调只到临时回环服务。可设置 `MARINA_JOURNEY_IMAGES` 保留截图。

委派目录联测在临时 Git 项目中给主对话工作树和项目根写入不同内容。1280 像素下逐一选择共用主对话工作树、项目根和独立工作树，从收到任务的模拟智能体读取目录及文件。320 像素下打开安装确认后更换命令，旧确认应失效，核准新命令后手动继续原尝试。服务端另验重启、停止、重复提交、配对权限、共用目录回滚和清理。截图同样使用 `MARINA_JOURNEY_IMAGES`。

子任务的 PR 保留原有关联。需要监视时，在本机审查页核对接收提醒的主对话，再明确开启。多层委派只唤醒最上层主对话。旧的子任务监视会暂停，保留原阈值，确认后再开启。在 320 和 375 像素的手机视口与桌面上核对中英文监视状态、主对话跳转和停用。提醒须等接收方确认送达才计数。回执不明时暂停，由用户核对后手动重开。服务端用临时项目和模拟机器人共用一个账号，核对审批、计划确认、限流、停止、恢复及重启时的提醒。检查名称重合、提交号暂缺或问题已解决时，也要按最新结果通知。测试不访问外部代码平台和聊天平台。

浏览器测试建立临时主机和空白浏览器目录，程序由测试夹具提供。第一项覆盖默认程序未发现、已有两个实例、从 375 像素页面选择身份并把首条消息送达。第二项覆盖桌面创建、查看本机登录命令、自检、手机排队、取消和再次发送。程序接收的工作目录、身份、消息交付状态及发件箱都要与界面一致。手机尺寸由桌面 Chrome 模拟。

服务端专项还覆盖并发修改、身份目录被替换、程序被移走、错误路径不回显、同一实例的并发限制与额度恢复、主机重启后的未确认消息。登录命令测试只调用临时目录里的打印程序，断言目录和参数逐字一致。

恢复验收在临时 Git 仓库里修改三个文件。浏览器分别使用桌面独立工作树和 375 像素共享目录，核对取消、共享确认、恢复、回滚前备份和历史标记。服务端还模拟选择后文件变动、会话核实失败、重复请求、主机关闭及数据库中断。浏览器使用测试驱动，真实 Codex 协议由下方的可选脚本单独验证。

`work-browser.mjs` 在同一个真实线程验证指令、目标、切换厂商前未投递、草稿保留、计划修订和一次确认执行。测试驱动模拟模型与用量回报，自动选项应展示上轮明确版本。`settings-browser.mjs` 检查目录切换、地址恢复和单独分区滚动。`bots-browser.mjs` 先运行 `bots-https.mjs`，使用临时证书和生成的转发规则验证六个平台的 HTTPS 回环，检查换绑后收发状态独立和帮助命令零启动。接入自检覆盖 320 中文与 1280 英文，模拟平台令牌失效、地址不一致和更正，验证本机刷新不联网、成员拒绝与重复回执可区分、复制的排障摘要不含配置或原始错误。由系统 OpenSSL 在临时目录生成证书，测试不改系统信任。随后检查六个平台的字段、钉钉与企业微信审批方式、过期提示和离线任务。用临时执行主机及自托管收件机真实停止、重连，检查正文只在本机点开后可见，双窗口核对后只执行一次。平台出口均为内存模拟。

切换验收在 320 像素触屏和 1280 像素桌面进行。用两个隔离的 OpenCode 测试实例验证取消、不带历史、预览过期、更新后再确认和切换后的交付。脚本核对临时程序实际收到的请求、环境、提示文字、前后空格和历史标记。服务端专项还覆盖跨驱动、已退出进程的迟到事件、正在验证的工作区、同一请求的重复回执、身份目录替换及超预算对话。

后台任务验收使用临时主机和测试驱动。两种宽度都检查工具无结果、重复结束、重用编号、跨回合收尾、就绪时机和从另一张页面读取完整历史。通知专项通过本地模拟推送服务核对条数、内容与主机重启后的结果。

模型菜单验收使用 320、375 和 1440 像素窗口，核对代码复制、工具折叠、官方程序登录指引、键盘操作、收藏、搜索、推理强度、引用、跨实例预览和新线程首发。驱动只在内存里记录收到的参数，不消耗账号额度。空首页用例另含 709 像素窗口，检查文件夹筛选与路径核对、取消、选择模型和新待办出现时保留草稿。设置 `MARINA_MODEL_IMAGES` 为已有目录可保存测试截图。

验证状态验收同时打开 320 像素触屏和 1344 像素桌面窗口。临时仓库声明一条仅写入测试目录的 Node 命令。打开确认框后先核对命令没有执行，批准后对照正在验证、通过、文件变化、证据过期和同一张审查卡的状态。最后确认设置与诊断的目录只移动焦点，不触发操作。

`model-browser.mjs` 也从单环境空收件箱进入。320、375 和 1440 像素下分别核对目录、权限、模型选项、待办插入和草稿折叠。首次发送用临时目录和内存驱动，检查写入的线程、实际消息、模型与推理强度。快速输入框不应提供终端。完整新建窗口另验对话和终端草稿分离、终端与模型的切换、模型菜单内「新会话与历史」的嵌套返回，以及每种屏宽只有一个通用新建入口。

`navigation-browser.mjs` 用一个临时 Git 仓库和两个线程在 1280、320 和 375 像素下检查次级页面。检查桌面项目分组、手机项目抽屉、系统后退与搜索保留，点项目旁的加号核对默认目录。再逐一检查工具菜单、审查列表和文件差异、工作树新建与取消、设置目录、设备配对、免打扰、通知和诊断。桌面还通过搜索打开模型选择器。测试核对分区实际焦点、标题遮挡、筛选词保留和最终设置、线程数。

### Git 与 PR

`git-preferences-browser.mjs` 从“设置 → 差异与 PR”和对话侧栏进入，用临时 Git 仓库核对搜索焦点、项目与分支选择、命名冲突、跨窗口保存和新工作树。它会生成两种说明并撤销一个文件的暂存，核对正文、工作区和其他暂存项不变。PR 读取只用注入的模拟接口，预选压缩合并不会请求凭据、开启自动合并或发起外部写入。回环中的配对控制和只读设备只看主机记录。脚本会断开连接，更新主机的记录，重连读取新标题，撤销后检查旧内容已移除。设置 `MARINA_GIT_IMAGES` 为已有目录可保留画面。

## 可选的真实命令行集成

用已安装且可信的官方可执行文件。程序会在当前系统用户的权限下运行。测试入口接受可执行文件的绝对路径，既不会自动下载程序，也不需要输入任何登录资料。

```sh
node evals/providers/codex-local.mjs "$(command -v codex)"
node packages/provider-opencode/test/live-local.mjs "$(command -v opencode)"
```

- Codex 使用独立的 HOME、CODEX_HOME 和回环 Responses 端点。脚本在 A、B 两轮间重启主机，随后回滚到 A 再重启。第三轮 C 的历史必须包含 A 且排除 B。恢复备份后，第四轮 D 必须包含 A、B 且排除 C。第五轮 E 改用第二个测试模型，沿用原生会话。第六轮 F 主动改为另开会话，逐字比对转交的摘录，确认其中有 A、B、D、E 且没有 C。同时核对请求的模型、用户分支、文件、六份交付回执、逐轮用量以及按实例汇总的结果。协议依据见 [Codex app-server](https://developers.openai.com/codex/app-server/)。
- OpenCode 2 使用独立目录、临时项目、本机回环端点和脚本化回复，覆盖审批、续接、中断、回合内引导以及异常断线。详细场景见[驱动说明](../../packages/provider-opencode/README.md)。
- 这里的真实程序验收验证本机协议。云端模型、实际付费、真实账号登录、系统钥匙串的隔离性和公网连接均不在本组验收范围内。

## 专用主目录

本机设置生成的登录命令会在一次性的子 shell 中切换到专用主目录，按驱动设置 HOME、XDG 目录、CODEX_HOME 或 CLAUDE_CONFIG_DIR。登录由用户在终端中完成。命令采用 [Codex CLI](https://developers.openai.com/codex/cli/reference/) 的 `login`、[Claude Code CLI](https://code.claude.com/docs/en/cli-reference) 的 `auth login` 及 OpenCode 2 的 `auth login --standalone`。通用 ACP 没有统一的登录入口。

主机只管理程序配置和启动环境。请留意 CLI 可能另行使用操作系统服务、钥匙串或项目配置。自定义路径只应指向信任的程序，实例参数和自定义变量不适合保存凭据。
