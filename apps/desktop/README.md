# Ruddan 桌面应用（Tauri 2）

桌面窗口加载与浏览器相同的 Web 界面。默认使用本机服务，带 `--url` 时只连接指定主机。macOS 还提供 [Swift 桌面壳](../desktop-macos/README.md)，两者各有独立的构建和验证入口。

## 启动与退出

- 本机优先使用 `$MARINA_HOME/bin/marina`，安装根目录默认为 `~/.marina`。未安装命令行工具时，带单文件服务的应用包会调用内置的 `marina-engine/marina start`。首次展开位置、私有运行时和数据目录见[单文件版说明](../../install/packaging/single-executable.md)。
- 桌面、CLI 与浏览器复用同一个本机服务。关闭窗口后，服务和线程继续运行。在已经安装命令行工具的主机用 `ruddan status` 和 `ruddan stop` 核对或停止。如果只安装了 macOS 应用，可在对应应用包的 `Contents/Resources/marina-engine/` 下运行 `./marina status` 或 `./marina stop`。
- `marina-desktop --url https://ruddan.example.org/app` 以仅远程模式启动，不安装或启动本机服务。可用 `--url=地址`。地址需包含 HTTP 或 HTTPS 协议与主机，不含用户名、密码、查询参数、片段或配对码。程序会保留远程地址的端口与路径。需要跨网络连接时请使用可信的 HTTPS 网关，在页面中完成配对。
- 窗口只允许当前来源的 HTTP 或 HTTPS 页面。另开窗口和其他协议导航会被拒绝。网页没有原生文件、进程、终端或系统命令的 IPC 权限。界面通过 Ruddan 自身的 RPC 工作，权限边界见[安全模型](../../SECURITY.md)。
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
# macOS
node apps/desktop/scripts/verify-webview.mjs --package apps/desktop/src-tauri/target/release/bundle/macos/Ruddan.app
# Linux，在隔离的显示和会话总线中运行
xvfb-run -a dbus-run-session -- node apps/desktop/scripts/verify-webview.mjs --package apps/desktop/src-tauri/target/release/bundle/deb/*.deb
~~~

- [Windows 原生联测](../../install/packaging/windows/README.md)需要同架构的 Node、WebView2 和 7-Zip。将 NSIS 安装器路径传给 `--package`，只提取核对过的文件，不执行系统安装。
- 启动失败时，窗口只显示当前模式需要的说明。本机模式列出目录检查和 `ruddan doctor`，远程模式说明如何填写 `--url`。提示页只包含本地文本和样式，不显示原始地址、日志或命令行参数。验收使用一个不可用的临时安装目录和一个无效地址，分别检查可见提示和原始数据。
- TypeScript 覆盖启动计划、端口、来源、已有目录的检查与首次安装。Rust 测试直接执行原生入口的地址解析、导航判定和导出规则。两组规则测试不需要准备内置服务资源。
- `--package` 在临时目录展开包，检查桌面入口和可执行位，并将内置服务与 `apps/desktop/resources/marina` 逐字节比较。若单文件程序在别处，可将其路径作为位置参数传入。省略 `--package` 可以只检查独立构造的同类目录。测试程序默认使用调试配置编译，追加 `--release` 可使用发布配置。若设置过 `CARGO_TARGET_DIR` 或构建时加了 `--debug`，请相应调整包路径。
- 使用同一套原生启动和窗口逻辑的隐藏测试程序加载真实设置页，核对使用数据的下载与预览、诊断包的路径脱敏和两份独立文件。测试还尝试打开普通临时对象，要求原文档保持可用。关闭窗口后 CLI 复用原服务。第二个全新窗口以仅远程模式访问同一个回环地址，检查没有创建新服务或文件。测试结束后停止临时服务。
- 本机验收使用 macOS arm64 和 Debian 12 arm64 虚拟机、Rust 1.101 和 Tauri 2.13。另在虚拟机中安装 `.deb`，启动实际桌面程序、核对内置服务与 CLI 的进程及环境相同，再停止服务并卸载。测试不用真实账号或真实登录项。Windows 的原生运行情况需另行记录，系统服务注册尚未接入。
- 不要把编译和回环测试等同于公网、真机或系统签名验收。面向正式用户的构建要单独验证升级、权限和重新登录后的行为。

## 保留的目录版打包流程

当应用需附带已经安装的目录副本时，可继续用 `node apps/desktop/scripts/pack-sidecar.mjs --home 待核对的安装根目录` 检查清单。指定 `--out apps/desktop/resources` 才写入 `marina-home/`，之后用 `npm run app:home --workspace @marina/desktop -- --bundles app` 选择目录版资源映射。切勿把用户数据目录直接打进包里。

这一路径先核对私有 Node、启动器、工作区链接、生产依赖和原生模块。缺少本机安装时，`scripts/install-bundle.mjs` 从受控副本生成启动器，保留原有的数据、真实目录、较新版本和已安装的运行时。规则见 [sidecar.ts](src/sidecar.ts) 和 [install-bundle.ts](src/install-bundle.ts)。此路径保留原有目录夹具测试，单文件桌面端的联测只覆盖 `marina-engine/marina`。
