# 安装器与启动器（WP-16 安装部分）

创建：2026-12-11，对话「质量与平台」的负责人。对应需求：FR-INS-01、02、09，FR-ENV-01、05、06、11。

## 用法

拿到符合本机平台的单文件程序后，按[单文件版说明](packaging/single-executable.md)启动。下列命令适用于目录版。

在 Linux 上用目录版安装时，请准备 Python 3、make 和 C++ 编译器。安装器用私有 Node 的头文件编译原生终端。单文件版已包含对应组件。

```sh
sh marina/install/install.sh                                   # 装到 ~/.marina，装完启动
MARINA_HOME=/opt/ruddan sh marina/install/install.sh --no-start --no-path
```

从地址安装时，程序副本必须能核对（SHA256、Ed25519 签名至少给一样），否则拒绝安装：

```sh
MARINA_SOURCE=https://<发布地址>/ruddan-0.1.0.tar.gz MARINA_SHA256=<校验值> sh -s -- --no-start
# 或者直接执行发布时生成的脚本，地址、校验值、签名已固定在里面：
curl -fsSL https://<发布地址>/ruddan-install-0.1.0.sh | sh
```

打包、签名与生成这种脚本见 `packaging/README.md`。

安装完成后，用 `ruddan` 启动。升级后仍可用 `marina`，两个入口使用相同的安装目录、服务和数据。环境变量 `MARINA_HOME`、`MARINA_DATA_DIR` 和系统服务名保持不变。

```sh
ruddan                 # 没在运行就启动服务端，然后打开 Web 界面
ruddan start | serve | stop | restart | status | open
ruddan service install | uninstall     # 注册为后台服务：macOS 用 launchd，Linux 用 systemd
ruddan doctor                            # 查看状态，同时核对运行时、服务端入口和智能体路径
ruddan backup [目标]                     # 备份数据，默认放在 <安装根目录>/backups/
ruddan backup verify <备份>              # 校验一份备份
ruddan backup export <备份> --out <目录>  # 校验后逐表导出 JSONL，支持目录和 .tar.gz
ruddan restore <备份>                    # 校验通过后停止服务并恢复，原数据保留在旁边
ruddan start                             # 恢复后重新启动并核对线程
ruddan uninstall [--purge]
```

不属于启动器的命令（`pair`、`thread`、`inbox` 等）会原样转给命令行扩展 `apps/cli`：启动器按它 `package.json` 里的 `bin` 声明找到入口，用私有 Node 运行，并把 `MARINA_HOME`、`MARINA_DATA_DIR`、`MARINA_PORT`、`MARINA_URL` 和登录 shell 的搜索路径交给它。

`ruddan status` 用于快速查看本机进程、访问地址和路径。服务停止后，上次使用的端口仍保留给下次启动。此时命令行不会连接该端口或自动选择另一台服务。可以继续用 `ruddan env list` 查看已配对的环境，或用 `ruddan --env <名字> env status` 指定环境。

## 它做了什么

1. `install.sh` 只用系统自带的 `sh`、`tar`、`curl`（或 `wget`）和校验工具：
   下载官方 Node 发行包并与官方 SHA256 清单比对，装成**私有运行时**，所以机器上不需要预装 Node（FR-INS-09 的“不要求预装运行时”）；再把一份程序副本放进 `app/releases/<编号>/`。
2. `install.mjs` 接着做：在这份副本里装全部依赖、构建 Web 界面、剪掉开发依赖；跑一次 `scripts/postinstall.mjs`；把 `app/current` 原子地指向新副本；保留稳定的 `bin/marina`，用相对链接提供 `bin/ruddan`，挂载两条命令时保留已有程序。

从地址下载程序副本时，`install.sh` 在解压之前先核验：SHA256 用系统自带的 `shasum` / `sha256sum`；Ed25519 签名用刚装好的私有 Node 验，验签的程序写在脚本里，不从下载的包里取。没给校验值也没给签名就拒绝，除非显式设 `MARINA_ALLOW_UNVERIFIED=1`。包里有链接、或有指向解压目录之外的路径，也不解压。被拒绝的安装不留空目录。
3. `ruddan` 启动器：选端口、按登录 shell 的搜索路径启动服务端、等待就绪、打开界面；以及停止、后台服务注册、自检、卸载。

安装后的目录：

```
~/.marina/
  app/releases/<编号>/     各版本的程序副本（保留最近 3 个，回滚时还有得选）
  app/current -> …         当前版本
  runtime/node/            私有 Node
  bin/ruddan               当前命令，指向同目录中的 marina
  bin/marina               后台服务与旧命令的固定启动器（FR-ENV-11）
  data/ log/ run/          数据库、日志、附件；运行时的进程号和端口（FR-ENV-06）
```

与安装器约定的环境变量（启动器传给服务端）：

| 变量 | 含义 | 服务端是否读取 |
| --- | --- | --- |
| `MARINA_HOME` | 安装根目录 | — |
| `MARINA_DATA_DIR` | 数据目录 | 是（`apps/server/src/main.ts`） |
| `MARINA_PORT` | 服务端监听端口；上次的端口还空闲就沿用 | 是 |
| `MARINA_HOST` | 监听地址，固定 `127.0.0.1`（FR-ENV-05） | 本机服务只允许回环地址，远程访问使用独立的配对网关 |
| `PATH` | 登录 shell 的搜索路径 + 私有 Node（排最后） | 供服务端发现智能体（FR-INS-08） |

## 已验证（2026-12-11，macOS arm64）

- 从源码目录完整安装，11 到 20 秒（含下载并校验 Node v24.24.0、装依赖）。
- **经管道执行**（2026-12-12）：对着本机的下载服务，真的用 `curl | sh` 执行发布时生成的脚本：下载、SHA256 核对、Ed25519 签名核对、装依赖、启动器可用，共 11 秒。没给校验值、校验值不符、签名不符、没给公钥、包里有链接、包里有 `../`，六种情况都被拒绝。用例在 `packaging/test/release.test.mjs`（需要联网装依赖的那个默认跳过，设 `MARINA_PACKAGING_E2E=1` 才跑）。
- 有锁文件时执行 `npm ci --ignore-scripts`，仅在 Linux 没有可用原生终端时单独构建 `node-pty`。安装器为 macOS 的 `spawn-helper` 补上执行权限，在切换版本前验证原生模块。组件缺失时会停止并保留原来的版本指针。
- `ruddan start`、`restart`、`stop`、`status`、`doctor`、`help`；重启之间端口保持不变；只监听 `127.0.0.1`。
- 安装时构建 Web 界面，再把开发依赖剪掉（装出来只带生产依赖）。界面构建失败时默认中止安装；开发期可加 `--allow-missing-web`。
- 命令转发：用一个临时的命令行扩展实测过，启动器能按 `bin` 声明找到入口并带上环境变量调用它。
- 在线备份时服务继续运行。恢复之前先校验，缺失或损坏的备份不会中断当前服务。恢复会在原目录旁准备新数据并保留旧目录，请预留空间。目录权限、清单、手动核对与中断处理见[备份格式](../packages/backup/FORMAT.md)。
- 可从项目根目录运行 `node --test install/test/runtime.test.mjs` 复核路径、运行环境和服务配置。

## 单文件与用户服务验证（2026-12-29）

- macOS arm64 与 Debian 12 arm64 在无系统 Node、npm 或 Go 的运行环境中，验证了三个启动请求只启动一个服务、CLI、Web 和两类原生 PTY。命令见[单文件版说明](packaging/single-executable.md)。
- Debian 12 临时虚拟机的真实用户级 systemd 已验证注册、停止、重启、环境和端口复用、注销。目录名含中文、空格、百分号、美元符号和 `&`。同时验证已有独立进程时拒绝注册，原进程仍可用 `ruddan stop` 停止。
- Linux 用户服务用 `systemd-run --user --scope` 单独管理终端宿主。Debian 12 已验证正常重启和主进程异常退出后自动恢复，智能体和用户 Shell 的原进程及变量均保留。退出登录或关闭系统仍可能结束这些进程。
- 切换模式前请先停止独立服务，或用 `ruddan service uninstall` 注销后台服务。后台服务启动时会按子进程实际使用的搜索路径重新自检，可在 launchd 服务日志或 `journalctl --user -u marina.service` 查看结果。
- 首次启动时，启动器会说明数据目录、使用数据选项和退出方式。打开本机页面后，使用[首次使用向导](../README.md)查找程序和关联项目。

## 验证范围以外

- macOS 的自动验收通过替身检查 launchd 参数，执行固定程序副本。真实账号的登录项保持原样。
- Debian 虚拟机的单文件验证不覆盖所有发行版、CPU 架构和目录版安装脚本。
- [Homebrew 本地安装与升级](packaging/homebrew/README.md)已验证。公开 tap、正式发布地址和发布签名仍待落实。
- Windows x64 和 ARM64 的[试验构建](packaging/windows/README.md)含单文件程序与当前用户桌面安装器。系统服务注册尚未接入，Windows 原生验收范围单独记录。
- 一个实测事实：只改包的 gzip 校验和，系统 `tar` 照样能解开（它读到归档结束标记就停了，不看 CRC）。所以完整性只能靠 SHA256 与签名。

## 维护提示

`install.sh` 里的变量一律写成 `${名字}`。macOS 自带的 `/bin/sh` 在变量名后面紧跟中文时会解析错，而 `sh -n` 查不出来，只有实际运行才暴露。
