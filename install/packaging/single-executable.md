# 单文件可执行程序

FR-INS-02、FR-INS-09、FR-ENV-01、FR-ENV-03 与 FR-ENV-11。下文介绍 macOS 和 Linux 的单文件构建与服务管理。Windows x64 和 ARM64 请参阅 [Windows 试验构建与验收](windows/README.md)，其中说明了本机服务与登录自启的区别。

## 使用

拿到匹配当前平台的 `ruddan` 后即可离线启动。用户机器上无需安装 Node、npm、Go 或编译器。Git 和官方智能体程序仍需按实际用途另行安装。模型登录只在官方程序内完成。

~~~sh
./ruddan                 # 启动或连接本机服务并打开浏览器
./ruddan start           # 只启动，输出本机地址
./ruddan status
./ruddan doctor
./ruddan env status --json
./ruddan stop
./ruddan serve           # 前台运行
~~~

要临时使用独立的空白环境，可在同一终端先设置 `export MARINA_HOME="$(mktemp -d)"`，再运行上面的命令。若外部环境已指定 `MARINA_DATA_DIR`，也要将它指向空白目录。程序不会替你更改登录脚本。

- 默认安装根目录为 `~/.marina`。运行时和程序在首次启动时展开到 `standalone/<清单摘要>/`。临时目录内容核对通过后才会作为完整版本生效。每次启动会复核文件、权限和工作区链接。检测到损坏会停止，并指出需要检查的版本目录。
- 单个文件用于交付。原生终端、Web、工作区包和私有 Node 在运行时需要磁盘空间。首次解包后，原文件和展开的程序都要保留。多次启动使用相同版本。新的程序清单对应新的目录，旧版本仍在。
- 与目录版共用 `data/`、`log/` 和 `run/`。可通过 `MARINA_DATA_DIR` 指定数据目录。执行前确认使用的是预期的环境，升级前请做备份。在同一环境内重新执行 `start` 会连接已有的服务。要切换执行版本，先停止当前服务。
- `./ruddan service install` 显式注册后台服务。已有独立进程时，请在合适的时间执行 `./ruddan stop` 再注册，避免打断会话。主机保留当前程序的独立副本，位置在 `standalone/service/<清单摘要>/marina`。后续下载另一份程序不会替换注册时的副本。先用原版本的 `service uninstall` 注销，再用所选版本注册。后台注册会改变当前账号的登录行为。
- 注册后用 `./ruddan start` 等待服务就绪并取得地址，用 `./ruddan status` 核对端口与数据目录。服务管理器启动时会按实际的程序搜索路径重新自检，不触发登录。Linux 可查看 `journalctl --user -u marina.service`，macOS 可查看安装根目录下 `log/service.out.log`、`log/service.err.log`。仅执行 `stop` 仍保留登录自启。注销后可用 `serve` 前台运行。
- `./ruddan uninstall` 清除当前版本的展开文件和对应的后台副本，保留用户数据、原始可执行文件及目录版程序。已下载的原文件由用户自行管理。带 `--purge` 会删除安装根目录中的默认数据、日志和运行状态，不能恢复。自定义根目录外的数据不在其内。

## 构建和验证

在仓库根目录使用官方 Node.js 24 发行版、[Go 工具链](https://go.dev/dl/)和本机原生工具。持续集成使用 Go 1.27。Go 入口仅依赖标准库，通过 [embed](https://pkg.go.dev/embed) 包含程序和清单，构建时禁止自动下载 Go 模块。产品逻辑仍由已有启动器、服务与 CLI 执行。

~~~sh
npm ci --ignore-scripts --no-audit --no-fund
# Linux 需安装 Python 3、make、g++ 并在本机编译 node-pty
if [ "$(uname -s)" = Linux ]; then
  npm_package_config_node_gyp_nodedir="$(node -p "require('path').resolve(process.execPath, '../..')")" npm rebuild node-pty
fi
node scripts/postinstall.mjs
npm run build:web
node --test install/packaging/test/single.test.mjs
node --test install/packaging/single/accept.mjs
node install/packaging/single/build.mjs --out ../release/ruddan
~~~

构建要求已生成 Web 产物、Node 发行目录包含 LICENSE、原生终端与当前平台匹配。构建器输出 JSON，列出文件数、目标平台、Node 版本、大小、可执行文件 SHA256 和版本目录名。指定的输出文件与旁边的签名文件必须尚不存在。请把输出放在源码树外。发布给他人时应从干净副本构建，在最终签名后核验。

可以用现有[发行工具](README.md)的发布密钥为最终二进制附上 Ed25519 签名。以独立可信渠道分发公钥和校验值。以下命令的变量应指向本机受控的密钥路径与已核对的值。

~~~sh
node install/packaging/single/build.mjs --out ../release/ruddan --sign-key "$MARINA_RELEASE_PRIVATE_KEY_FILE"
node install/packaging/release.mjs verify ../release/ruddan --public-key "$MARINA_RELEASE_PUBLIC_KEY_FILE" --sha256 "$MARINA_SHA256"
~~~

清单复核只用于本地文件完整性，不能证明下载来源。macOS 构建默认作本机临时签名并执行 `codesign --verify --strict`，不包含对外发布需要的 Developer ID 签名或公证。更改外层系统签名后须重新生成针对最终文件的校验值和发布签名。发布流程另见 [Apple 的分发说明](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)。

## 自动验收范围

Linux 的 [CI 作业](../../.github/workflows/quality.yml)在备好工具和缓存后，新建只启用回环接口的网络命名空间。测试进程使用普通账号。单文件验收开始与结束时都会检查网络接口，并逐项核对本机首页、离线清单和构建资源。随后在同一网络中安装带签名的目录版，检查网页与终端。这里只验证本机能力，真实云模型、外部仓库与推送仍需要对应网络。

备份场景会在同一个临时服务上检查缺失备份不会停服、在线创建备份、逐表重新导出、恢复前后两份数据保留及重启后环境与线程一致。命令行同时覆盖检查点查询、安装指令帮助和全局 JSON 选项。

`single/accept.mjs` 使用临时发布密钥，核对外层签名后只保留可执行文件。它在 PATH 中没有 Node、npm、Go 的临时账号目录中同时执行三个启动请求，检查服务唯一性、Web 资源、CLI、驱动能力和两份原生 PTY。重启后核对进程、环境标识和不同的 Shell 变量。最后检查前台进程、同长度的内容损坏以及单文件版卸载后旧安装与用户数据仍在。

自动验收通过替身记录打开浏览器与注册服务的系统调用。在 macOS 和带 systemd 的 Linux 上另实际运行生成的后台副本，核对自检和服务状态。真实登录项、硬件电源行为、Windows 和公开发布不在这条自动验收内。Linux 用户服务的参数展开规则见 [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) 和 [systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。
