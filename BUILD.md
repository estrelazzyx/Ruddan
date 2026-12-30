# 构建 Ruddan

所有命令都在仓库根目录执行。Web、服务端、命令行和收件机使用同一份 `package-lock.json`。日常使用请直接运行 `npm start`，首次没有依赖目录时会执行 `npm ci`。从更新前的工作区构建时，先停掉正在使用这个目录的开发进程，再运行 `npm ci`。

| 用途 | 命令 | 主要产物 |
| --- | --- | --- |
| 校验四个 TypeScript 工程 | `npm run typecheck` | 核心包和服务端、Web、CLI、桌面工具的检查结果 |
| 仅构建网页 | `npm run build:web` | `apps/web/dist/` |
| 构建当前平台的 Node 运行包与收件机 | `npm run build` | `dist/Ruddan-node-<系统>-<架构>.tar.gz`、`dist/ruddan-receiver.mjs`、`dist/SHA256SUMS` |
| 构建含 Node 的独立程序 | `npm run build:standalone` | 以上产物和 `dist/<系统>-<架构>/ruddan`，Windows 为 `ruddan.exe` |
| 构建本机全部组件和桌面客户端 | `npm run build:all` | 以上产物和同一平台目录中的桌面包与校验文件 |
| 在仓库外验收 Node 运行包 | `npm run test:build` | 校验文件、独立 CLI、启动、重启、收件机和异常情况 |
| 用临时环境验收服务 | `npm run test:smoke` | HTTP、离线资源、本机 RPC、审批及退出等检查 |

## 1. 在本机构建

推荐安装 Node.js 24.24.0、npm 和 Git，Node.js 版本下限为 24.2。使用 nvm 时，`nvm install` 会读取仓库内的 `.nvmrc`。Linux 编译终端依赖需要 Python 3、make 和 C++ 编译器。安装时请保留开发依赖。

```sh
npm ci
npm run build
npm run test:build
npm run test:smoke
```

`npm run build` 先检查四个工程、构建网页，再收集服务端、CLI、共享包、生产依赖、原生终端组件与许可文件。Node.js 24 直接运行服务端和 CLI 的 TypeScript 源文件。打包采用独立程序的文件清单，排除本机数据、用户配置、测试夹具和桌面构建缓存。网页需要 Ruddan 服务提供的接口，请从服务地址访问。

## 2. 使用运行包

运行包适用于同一系统和 CPU 架构。解压后只需本机 Node.js，无需连接 npm。以 Apple 芯片的 Mac 为例，先将归档、收件机和 `SHA256SUMS` 一起复制到一个空目录。

```sh
shasum -a 256 -c SHA256SUMS
tar -xzf Ruddan-node-darwin-arm64.tar.gz
cd Ruddan
node ruddan.mjs
```

在浏览器中打开 [Ruddan](http://127.0.0.1:47100/)。在同一目录的另一个终端里运行 `node ruddan.mjs cli env status --json` 检查服务。首次启动会在运行包内恢复工作区链接，需要目录可写。换版本时先备份 `.data/`，新程序解压到新目录后用 `--data-dir` 指向要使用的环境。原生 CLI 的默认数据位置与源码运行方式不同，详见[独立程序](install/packaging/single-executable.md)。

只部署聊天机器人收件机时，可以单独复制 `dist/ruddan-receiver.mjs`，用 `node ruddan-receiver.mjs --help` 查看命令。请将接入配置保存在仓库之外的私有位置，按[收件机说明](packages/im-gateway/docs/receiver.md)连接常在线设备。未启用收件机时，使用原有直连方式。

## 3. 构建原生客户端

含运行时的独立程序需要官方 Node.js 24 发行包，安装根目录应有随附的 LICENSE。另需 Go 1.27。桌面端还需 Rust、Cargo 和本机 Tauri 构建依赖，使用仓库内的 CLI 与 Cargo.lock。CI 的编译器版本和系统依赖见[质量检查](.github/workflows/quality.yml)。

| 构建机 | 准备 | 完整构建的桌面产物 |
| --- | --- | --- |
| macOS 13.5 及以上 | Xcode 命令行工具，包含 Swift、macOS SDK 和签名工具 | `Ruddan.dmg` 和 `Ruddan.app.zip` 含本机服务，`Ruddan-WebKit.app.zip` 用于连接已有服务 |
| Linux | WebKitGTK 4.1、GTK、librsvg、OpenSSL 和 Debian 打包工具 | `Ruddan.deb` |
| Windows x64 或 ARM64 | 官方 Node.js 24.24.0、匹配架构的 MSVC、Windows SDK、WebView2 | `Ruddan-setup.exe` |

```sh
npm ci
npm run build:all
```

macOS 安装时打开 `Ruddan.dmg`，将 Ruddan 拖到「应用程序」。`Ruddan.app.zip` 内是同一个签名应用。需要传给别人时，请同时提供该平台的 `SHA256SUMS`，并注明是否已完成发行签名及公证。

单次原生构建面向当前主机的系统和架构。请根据交付目标分别在相应平台构建和验收。完整构建会先完成 Node 运行包。若没有原生工具链，可以先使用该运行包。独立程序在目标平台无需预装 Node.js，使用真实智能体仍需用户自行安装并登录相应程序。

macOS 产物在没有发行身份时使用本机签名。对外发布还需要项目所有者完成发行签名、公证及最终产物的重新校验。不要将开发签名当作公证。Linux 和 Windows 的测试条件见[桌面端说明](apps/desktop/README.md)和 [Windows 构建说明](install/packaging/windows/README.md)。

### 合并两个 Mac 架构

在两种 Mac 架构上用相同的源码和 Node.js 版本运行 `npm run build:all`。把各自的 `dist/darwin-arm64/`、`dist/darwin-x64/` 完整复制到同一台 Mac 的 `dist/` 下。两个目录都需要应用 ZIP、独立程序、`Ruddan-build.json` 和 `SHA256SUMS`。仅使用自己构建并确认来源的本机签名版本。

```sh
node scripts/mac-universal.mjs
(cd dist/darwin-universal && shasum -a 256 -c SHA256SUMS)
```

脚本比较两套输入，校验应用与内置服务，分别合并两个架构的桌面程序和服务，并逐个抽回核对。输出包含 `Ruddan.dmg`、`Ruddan.app.zip` 和校验清单。已存在的通用版目录不会被覆盖。此流程使用临时签名，遇到已有发行签名的应用会停止。分发前请按目标渠道重新签名、公证和验证。

## 4. 复核变更

```sh
node .lint/check.mjs --strict
node evals/security/scan.mjs
npm test
```

常规运行不需要执行全部开发测试。浏览器联测使用本机 Chrome 或 Chromium，支持 `CHROME_BIN`，详见[交互测试](tests/e2e/README.md)。安装器、真实终端和桌面验证需要对应的系统工具。建议在空白用户数据目录或临时目录中执行验证。
