# Ruddan 桌面应用（Tauri 2）

桌面窗口加载与浏览器相同的 Web 界面。首次启动使用本机服务，以后可以从菜单选择其他主机或设置每次询问。macOS 还提供 [Swift 桌面壳](../desktop-macos/README.md)，两者各有独立的构建和验证入口。

## 启动与退出

打开「连接 / Connect → 启动与连接」，快捷键为 Mac 上的 `⌘⇧O` 或 Windows、Linux 上的 `Ctrl+Shift+O`。打开新的主机会保留原有窗口。在「已打开的窗口」里选择原来的环境，点「回到窗口」就能继续之前的工作。窗口列表只在当前进程内有效。

| 需要的效果 | 怎么选 |
| --- | --- |
| 使用桌面版自带的服务 | 选「本机环境」并打开。服务运行后，可在同一窗口复制地址，在本机浏览器继续访问。 |
| 找到原来浏览器里的对话 | 选「连接已有主机」，输入原地址。例如 `http://127.0.0.1:47100`。如果粘贴的是带 `#/` 的对话链接，可点「去掉页面片段」并核对主机地址。 |
| 临时换到另一台主机 | 「下次启动」选「保持原设置」，然后打开。按主机页面提示配对。切换不会把对话或文件迁移到另一台电脑。 |
| 以后只连接该主机 | 选「记住本次选择」。点「仅保存」只改下次启动，点「打开」同时访问这台主机。 |
| 每次打开时自己选 | 选「每次询问」并点「仅保存」，下次启动会先显示选择窗口。 |
| 忘记之前记住的主机 | 保存「本机环境」或「每次询问」。这会清除启动地址，设备授权仍由主机的「设备配对与共享」管理。 |

桌面版把启动选择写入当前用户的应用配置目录 `dev.marina.desktop/startup.json`。只保存启动方式和你明确选择记住的主机地址。地址包含可选的路径，请勿在路径中填写密钥。读不到已有配置时会先询问。命令行的 `--choose`、`--local` 和 `--url` 任选一种，只覆盖本次启动。第一次就希望先选择主机时，可直接运行以下命令。

~~~sh
# macOS，已安装到「应用程序」
open -n /Applications/Ruddan.app --args --choose
# Linux
marina-desktop --choose
~~~

Windows 可在安装目录运行 `marina-desktop.exe --choose`，也可以将 ` --choose` 追加到桌面快捷方式目标的引号之后。

### 在系统浏览器中打开链接

点击对话里的网页链接、PR 标题、工单编号、终端端口或侧边浏览器的「用外部浏览器打开」时，桌面会先弹出一个本地确认窗口。先看加粗的目标域名和端口，再核对下方的完整网址。系统浏览器使用自己的登录状态。链接中可能带有查询参数或一次性信息，分享前请核对。

- 「打开」把本次确认的地址交给系统浏览器。无法启动浏览器时，可选「复制链接」。系统不允许自动复制时会选中网址，请按 `⌘C` 或 `Ctrl+C`。
- 「取消」、Esc、关闭确认窗口或关闭发起请求的对话窗口，都会放弃这次打开请求。同时点击多个链接时，保留先显示的目标，处理后再点击下一条。
- 仅处理对话窗口顶层页面里用户主动打开的 HTTP 和 HTTPS 新窗口链接。当前对话、草稿和启动主机设置保持不变。外链地址不写入启动偏好。脚本弹窗、嵌入网页、带用户名或密码的地址以及其他协议不使用此入口。

### Mac 系统通知

在安装好的 Ruddan.app 中选择「本机环境」。在设置中搜索「系统通知」，点击「允许系统通知」并在 macOS 的弹窗中确认。切到其他应用或最小化当前窗口即可接收提醒。点击横幅或通知中心的提醒，Ruddan 会回到相关对话或待办。退出应用后仍需提醒时，按主机分别配置 [Web 推送](../../README.md)。

- 「通知」里的总开关、类型、免打扰和隐私选项仍然生效。拒绝授权后可在「系统设置 → 通知 → Ruddan」里更改，回来时页面重新读取权限。
- 原生通道 `ruddanNotificationsV1` 仅接入桌面版自带的本机服务。它按窗口和启动端口核对顶层页面，只接受状态查询、用户点击授权和后台通知。打开的网页预览、启动选择页、连接其他主机的窗口和显式指定的 `--url` 均不提供此通道。
- 只有本地站内目标可以从提醒打开。关闭原窗口后重新连接，无法核实原来的目标时回到通知列表。系统横幅展示方式还受 Mac 的通知偏好和专注模式影响。
- 调试可运行 `node tests/e2e/desktop-notifications.mjs`。原生壳的验证见下方 WebView 检查，使用独立的测试投递器，避免向日常使用的 Mac 申请通知权限。

### 窗口与服务

- 本机优先使用 `$MARINA_HOME/bin/marina`，安装根目录默认为 `~/.marina`。未安装命令行工具时，带单文件服务的应用包会调用内置的 `marina-engine/marina start`。首次展开位置、私有运行时和数据目录见[单文件版说明](../../install/packaging/single-executable.md)。
- 桌面、CLI 与浏览器复用同一个本机服务。关闭窗口后，服务和线程继续运行。在已经安装命令行工具的主机用 `ruddan status` 和 `ruddan stop` 核对或停止。如果只安装了 macOS 应用，可在对应应用包的 `Contents/Resources/marina-engine/` 下运行 `./marina status` 或 `./marina stop`。
- `marina-desktop --url https://ruddan.example.org/app` 以仅远程模式启动，不安装或启动本机服务。可用 `--url=地址`。地址需包含 HTTP 或 HTTPS 协议与主机，不含用户名、密码、查询参数、片段或配对码。程序会保留远程地址的端口与路径。需要跨网络连接时请使用可信的 HTTPS 网关，在页面中完成配对。
- 每个对话窗口只允许首次连接的 HTTP 或 HTTPS 来源。网页自行打开新窗口和其他协议导航会被拒绝。启动设置的两项调用仅在内置的连接窗口启用，对话网页没有原生文件、进程、终端或系统命令的 IPC 权限。界面通过 Ruddan 自身的 RPC 工作，权限边界见[安全模型](../../SECURITY.md)。
- 本机页面可将使用数据和诊断快照导出到系统下载目录。只接受当前页面来源生成的对应 JSON，保留原文件，重名时增加编号。下载目录未配置或不存在时，保存按钮不可用。仅远程模式关闭这项原生下载。Swift 壳的保存面板由另一套接口处理。
- Linux 的 WebKitGTK 在下载前先询问导航。只有本机窗口已安装响应处理器时，才允许来自同一服务的临时对象地址继续到下一步。JSON 响应交给下载处理器再核对来源和文件名，其他响应直接忽略。普通临时对象不能替换主页面。网页没有新增的文件或进程调用权限。

## 构建嵌入服务的应用包

推荐按[构建指南](../../BUILD.md)在仓库根目录运行 `npm ci` 和 `npm run build:all`。产物在 `dist/<系统>-<架构>/`。macOS 可打开 `Ruddan.dmg`，把应用拖到「应用程序」，也可解压 `Ruddan.app.zip`。Windows 使用 `Ruddan-setup.exe`，Debian 系使用 `Ruddan.deb`。正式发布前需分别核对签名和平台兼容性。

### 单独构建桌面组件

需要 Node.js 24、Go、[Rust](https://rust-lang.org/tools/install/) 以及相应平台的 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。已锁定的依赖需要 Rust 1.97 或更高版本。Windows 使用 [x64 或 ARM64 的单文件和当前用户 NSIS 构建流程](../../install/packaging/windows/README.md)，对应的程序名为 `ruddan.exe`。macOS 和 Linux 开发者从仓库根目录执行下列命令。使用对应平台的原生 Node 发行版。

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
if [ "$(uname -s)" = Linux ]; then
  npm_config_nodedir="$(node -p "require('path').resolve(process.execPath, '../..')")" npm rebuild node-pty
fi
node scripts/postinstall.mjs
npm run build:web
node install/packaging/single/build.mjs --out apps/desktop/resources/marina
~~~

选择与构建机对应的命令。已有同版单文件程序时可直接放入暂存位置 `apps/desktop/resources/marina`。该文件应保留执行权限，重新构建前先移走旧产物。

~~~sh
# macOS
npm run app --workspace @marina/desktop -- --bundles app
# Linux
npm run app --workspace @marina/desktop -- --bundles deb
~~~

默认输出目录为 `apps/desktop/src-tauri/target/release/bundle/`。Tauri CLI 按[资源映射](https://v2.tauri.app/develop/resources/)把内置程序放入应用。公开发布前需另行核对系统签名、分发配置及目标机器兼容性，参见 [macOS 打包](https://v2.tauri.app/distribute/macos-application-bundle/) 与 [Debian 打包](https://v2.tauri.app/distribute/debian/)。

## 验证

~~~sh
node --test "apps/desktop/test/*.test.ts"
node_modules/.bin/tsc -p apps/desktop/tsconfig.json
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib
# Chromium 离线检查，可选加截图目录
node apps/desktop/scripts/verify-chooser.mjs
node apps/desktop/scripts/verify-links.mjs
# macOS
node apps/desktop/scripts/verify-webview.mjs --package apps/desktop/src-tauri/target/release/bundle/macos/Ruddan.app
# Linux，在隔离的显示和会话总线中运行
xvfb-run -a dbus-run-session -- node apps/desktop/scripts/verify-webview.mjs --package apps/desktop/src-tauri/target/release/bundle/deb/*.deb
~~~

- `verify-links.mjs` 用独立的 Chromium 配置检查鼠标、键盘输入、复制回退和长网址排版。`verify-webview.mjs` 在隐藏的原生窗口中使用测试点击，验证命令权限、取消、关闭来源窗口和单次确认。系统浏览器交接由本机记录器代替，测试不打开真实网页。
- [Windows 原生联测](../../install/packaging/windows/README.md)需要同架构的 Node、WebView2 和 7-Zip。将 NSIS 安装器路径传给 `--package`，只提取核对过的文件，不执行系统安装。
- 启动失败时，窗口只显示当前模式需要的说明。本机模式列出目录检查和 `ruddan doctor`，远程模式说明如何填写 `--url`。提示页只包含本地文本和样式，不显示原始地址、日志或命令行参数。验收使用一个不可用的临时安装目录和一个无效地址，分别检查可见提示和原始数据。
- TypeScript 覆盖启动计划、端口、来源、已有目录的检查与首次安装。Rust 测试直接执行原生入口的地址解析、导航判定和导出规则。两组规则测试不需要准备内置服务资源。
- `--package` 在临时目录展开包，检查桌面入口和可执行位，并将内置服务与 `apps/desktop/resources/marina` 逐字节比较。若单文件程序在别处，可将其路径作为位置参数传入。省略 `--package` 可以只检查独立构造的同类目录。测试程序默认使用调试配置编译，追加 `--release` 可使用发布配置。若设置过 `CARGO_TARGET_DIR` 或构建时加了 `--debug`，请相应调整包路径。
- 使用同一套原生启动和窗口逻辑的隐藏测试程序加载真实设置页，核对使用数据的下载与预览、诊断包的路径脱敏和两份独立文件。测试还尝试打开普通临时对象，要求原文档保持可用。关闭窗口后 CLI 复用原服务。第二个全新窗口以仅远程模式访问同一个回环地址，检查没有创建新服务或文件。测试结束后停止临时服务。
- 连接测试核对原生菜单、无效地址、仅保存与多次重启、损坏设置、原窗口草稿保留及另开窗口。单独的布局测试使用模拟连接接口，在离线 Chromium 中检查中英文、浅色和深色、鼠标与键盘。
- 安装与卸载应在目标系统单独验收。使用临时目录和测试账号，检查内置服务与 CLI 的进程和环境相同，结束后停止测试服务。Windows 的系统服务注册尚未接入。
- 不要把编译和回环测试等同于公网、真机或系统签名验收。面向正式用户的构建要单独验证升级、权限和重新登录后的行为。

## 保留的目录版打包流程

当应用需附带已经安装的目录副本时，可继续用 `node apps/desktop/scripts/pack-sidecar.mjs --home 待核对的安装根目录` 检查清单。指定 `--out apps/desktop/resources` 才写入 `marina-home/`，之后用 `npm run app:home --workspace @marina/desktop -- --bundles app` 选择目录版资源映射。切勿把用户数据目录直接打进包里。

这一路径先核对私有 Node、启动器、工作区链接、生产依赖和原生模块。缺少本机安装时，`scripts/install-bundle.mjs` 从受控副本生成启动器，保留原有的数据、真实目录、较新版本和已安装的运行时。规则见 [sidecar.ts](src/sidecar.ts) 和 [install-bundle.ts](src/install-bundle.ts)。此路径保留原有目录夹具测试，单文件桌面端的联测只覆盖 `marina-engine/marina`。
