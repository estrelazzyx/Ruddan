# Windows 试验构建

面向 Windows 11 x64 和 ARM64。桌面安装器使用 Tauri 和 NSIS，只安装到当前账号。单文件 `ruddan.exe` 带有 Node、Web、CLI、服务端和当前架构的终端组件。Windows 真机安装、WebView2、登录自启和系统签名仍需单独验收。用于开发验证的构建没有发行签名。

## 试用单文件

请核对文件来源、架构和发布方提供的校验值。进入程序所在目录后，可以在 PowerShell 中指定一份新的用户私有目录。这里的环境变量只影响本次会话及其子进程。

~~~powershell
$env:MARINA_HOME = Join-Path $env:USERPROFILE ("Ruddan-trial-" + [guid]::NewGuid())
$env:MARINA_DATA_DIR = Join-Path $env:MARINA_HOME "data"
$env:MARINA_HOME
.\ruddan.exe start
.\ruddan.exe status
.\ruddan.exe doctor
~~~

- 保存显示的试用目录。若要再次连接，请在同一命令窗口内继续操作，或将相同的两个变量设回原值。未设置目录时，默认使用用户个人文件夹下的 `.marina`。
- 直接运行 `.\ruddan.exe` 会尝试打开浏览器。也可以复制 `start` 输出的本机地址。关闭页面和桌面窗口后，服务继续运行。
- 用 `.\ruddan.exe stop` 停服。在移除本版之前，先在应用里结束不再需要的终端，再运行 `.\ruddan.exe uninstall`。这会删除本版本的解包副本，保留数据目录和下载的单文件。桌面安装包由 Windows 的已安装应用管理。
- 当前实现支持用户主动启动和停止。Windows 服务管理器注册尚未接入。找不到智能体时可以指定原生程序的路径。不会通过命令解释器运行批处理包装。使用 Git 和外部智能体时请分别安装相应软件，登录使用厂商自己的入口。

## 在 Windows 构建

从仓库根目录开始。准备对应架构的 [Node.js 24.24.0](https://nodejs.org/download/release/v24.24.0/)、Go 1.27、Rust 1.101 和 [Tauri Windows 构建依赖](https://v2.tauri.app/start/prerequisites/)。构建机使用 7-Zip 核对安装包内容，非标准路径可用 `SEVENZIP` 指定程序。首次构建需要下载工具和锁定的依赖。每次创建单文件请指定一个空闲路径，已有文件不会被覆盖。

~~~powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run build:web
go -C install/packaging/windows/launcher mod download
go -C install/packaging/windows/launcher mod verify
node --test --test-concurrency=1 install/test/windows-owner.test.mjs install/test/windows-terminals.test.mjs install/packaging/windows/portable.test.mjs apps/server/src/windows-program.test.ts
node --test --test-name-pattern "FR-TRM-08" packages/terminal-host/src/paths.test.ts packages/terminal-host/src/foreground.test.ts
node install/packaging/single/build.mjs --out apps/desktop/resources/marina.exe
node --test install/packaging/windows/accept.mjs
npm run app:windows --workspace @marina/desktop
$bundles = @(Get-ChildItem apps/desktop/src-tauri/target/release/bundle/nsis/*.exe)
if ($bundles.Count -ne 1) { throw "请核对本次生成的安装包" }
node install/packaging/windows/inspect.mjs $bundles[0].FullName apps/desktop/resources/marina.exe
node apps/desktop/scripts/verify-webview.mjs --package $bundles[0].FullName
~~~

最后一条需要本机 WebView2 运行时和与桌面程序架构一致的 Node。它从本次构建的安装器取出桌面、服务及随包加载器，在临时目录中启动隐藏的原生 WebView。它不会执行 NSIS 安装脚本。安装、升级、卸载和签名仍需在原生 Windows 上另外验收。

`app:windows` 自动从桌面图标生成 ICO，并在打包前核对内嵌服务与桌面程序的架构。桌面入口优先查找本机 `bin\marina.exe`，没有时调用安装目录下的 `marina-engine\marina.exe`。系统缺少 WebView2 时，安装过程可能需要下载组件，详见 [Tauri 的 WebView2 选项](https://v2.tauri.app/distribute/windows-installer/#webview2-installation-options)。

当前锁定的 `webview2-com-sys` 在 MSVC 上静态链接加载器。在 GNU 和 GNULLVM 目标上，[Windows 构建脚本](../../../apps/desktop/scripts/windows.mjs)从 Cargo 锁定的依赖中选择与目标架构一致的 `WebView2Loader.dll`。安装包将它放在桌面程序旁边。缺少对应依赖或架构不一致会中止构建。

## 从其他平台核对

构建 Web 并下载 Go 模块后，在 `build.mjs` 中传入 `--windows-node /path/to/node.exe` 和 `--out /path/to/ruddan.exe` 可交叉构建。请保留同目录的官方 `LICENSE`。构建器按 [Node 发行清单](https://nodejs.org/download/release/v24.24.0/SHASUMS256.txt)核对可执行文件，按架构选择匹配的 node-pty 组件。即使在其他平台构建，也必须使用 Windows 对应版本的 Node 运行时。

- `portable.test.mjs` 使用当前平台的 Node 和原生终端组件，验证不创建工作区链接的目录结构、实际 Web 页面、CLI 和本机环境。转发入口为普通 ESM 文件，工作区 TypeScript 仍从各自的源目录加载，见 [Node 的 TypeScript 支持说明](https://nodejs.org/api/typescript.html#type-stripping-in-dependencies)。
- `accept.mjs` 启动测试目录中的真实程序，核对并发首次启动、Web 逐文件一致、服务重启后两个终端各自保留进程和变量、备份还原和卸载。在其他系统上，`MARINA_ACCEPT_BINARY` 可以指向该系统的单文件版本，结果仅代表实际运行平台。
- `inspect.mjs` 测试 NSIS 压缩包，比较内置服务与受测单文件的全部字节，检查桌面程序、服务与包内 WebView2 加载器架构。若构建工具链要求独立的加载器 DLL，请追加 `--require-loader`。
- Windows 的终端宿主使用本机命名管道。前台进程组在 ConPTY 上保留未知状态。跨平台打包和文件检查无法覆盖 Windows 的桌面启动、系统权限、终端和安装卸载行为，仍需在原生环境运行验收。
