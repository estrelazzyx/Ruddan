# 打包与分发（install/packaging）

创建：2026-12-12，对话「质量与平台」的负责人。对应需求：FR-INS-01（Homebrew）、FR-INS-06（更新包必须验签）、FR-OPS-06（只通过能证明归属的方式安装）。

## 它解决什么

以前 `install.sh` 经地址下载程序副本时，下载完就直接解压执行，没有任何完整性或来源的核验。现在：

1. **发行包可复现**：同样的源码打出的 `ruddan-<版本>.tar.gz` 逐字节相同（自己按 ustar / pax 写 tar、自己拼 gzip 头尾，不依赖系统 tar 的参数差异）。
2. **带清单**：包里根目录有 `RELEASE.json`，列出每个文件的路径、SHA256、大小、权限。
3. **签名**：对整个包做 Ed25519 签名（`.sig`）。签名是确定性的，同样的包与钥匙每次签出来都一样。
4. **安装时核验**：从地址下载的程序副本必须能核对——SHA256、签名至少给一样，都不给就拒绝安装。验签用刚装好的私有 Node，验签的程序写在安装脚本里，不从下载的包里取。
5. **一个文件的安装命令**：发布时生成的 `ruddan-install-<版本>.sh` 把地址、校验值、签名、公钥写死在脚本里，环境变量覆盖不了。用户只需要 `curl -fsSL <地址> | sh`。

## 怎么用

```sh
# 在已安装 Node.js 24 和 npm 的 Ruddan 仓库根目录中运行

# 1.（仅首次发布）生成发布钥匙。升级时继续使用原来的密钥文件，在 --sign-key 传入原路径。私钥不要提交进仓库，也不要放进源码目录。
node install/packaging/release.mjs keygen --out ~/ruddan-release-key
# 公钥要公布出来（写进文档、主页），用户可以拿它核对安装脚本里的公钥。

# 2. 打包 + 签名 + 生成安装脚本与 Homebrew formula
node install/packaging/release.mjs build --out /tmp/ruddan-release \
  --version 0.1.0 --base-url https://downloads.example.com/ruddan \
  --sign-key ~/ruddan-release-key/ruddan-release.ed25519 --homepage https://example.com/ruddan

# 3. 发出去之前自己验一遍
node install/packaging/release.mjs verify /tmp/ruddan-release/ruddan-0.1.0.tar.gz \
  --sha256 "$(cut -d' ' -f1 /tmp/ruddan-release/SHA256SUMS)" \
  --public-key ~/ruddan-release-key/ruddan-release.ed25519.pub
```

产物：

| 文件 | 是什么 |
| --- | --- |
| `ruddan-<版本>.tar.gz` | 发行包（源码树 + `RELEASE.json`，不含依赖与构建产物） |
| `ruddan-<版本>.tar.gz.sig` | Ed25519 签名（base64） |
| `SHA256SUMS` | 包的校验值 |
| `ruddan-install-<版本>.sh` | 自带校验值与签名的安装脚本，**用户执行的就是它** |
| `homebrew/ruddan.rb` | Homebrew formula（版本、地址、校验值已填好） |
| `RELEASE-PUBLIC-KEY.txt` | 发布公钥，用来公布 |

用户那边：

```sh
curl -fsSL https://downloads.example.com/ruddan/ruddan-install-0.1.0.sh | sh
ruddan
```

## 安装脚本的核验规则

| 情况 | 结果 |
| --- | --- |
| 地址、校验值、签名都对 | 继续安装 |
| 没给校验值也没给签名 | 拒绝。显式设 `MARINA_ALLOW_UNVERIFIED=1` 才继续（会打出警告） |
| SHA256 不符 | 拒绝，不建版本目录 |
| 签名与包、公钥对不上 | 拒绝 |
| 给了签名没给公钥 | 拒绝 |
| 包里有符号链接或硬链接 | 拒绝（解压之前检查） |
| 包里有 `..` 或绝对路径的条目 | 拒绝 |
| 来源是本地目录 | 不核验（`--source <目录>`） |

一个实测得到的事实：**只改 gzip 尾部的校验和，系统 `tar` 照样能解开**——它读到归档结束标记就停了，不看 CRC。所以完整性只能靠 SHA256 与签名，不能指望压缩格式自带的校验（有测试固定这一条）。

被拒绝的安装不留空目录：版本目录在核验、解压都通过之后才建。

## 打进了什么、没打进什么

发行包排除 `node_modules`、`.git`、`.data`、`.npmrc`、`apps/*/dist`、`packages/*/dist`、桌面内嵌程序及构建目录、`coverage`、`.DS_Store`、`.env*`（保留 `.env.example` 等样例）、`*.log`、`*.pem`、`*.p12`、`*.pfx`、`*.key`。源码树含符号链接时打包会报错。见[完整排除规则](lib/archive.mjs)。

安装器装依赖、构建界面都发生在用户机器上（`install.mjs`），所以发行包不带依赖，也不带界面构建产物。

## 已验证（2026-12-12，macOS arm64，Node 24.24.0）

`node --test install/packaging/test/release.test.mjs`：5 个用例全过，全程只连本机回环地址——

- 两次打包逐字节相同；系统 `tar` 能解开；解开后的每个文件与清单里的 SHA256 一致；可执行位保留；超过 255 字节的路径用 pax 头；排除规则与链接检查。
- 签名与验签：改一个字节验不过，换一把钥匙验不过；`keygen` 的私钥权限是 0600，不覆盖已有的钥匙。
- 生成的安装脚本语法正确、用法能打印、formula 能通过 `ruby -c`。
- **真的从本机下载服务取包**：没给校验值、校验值不符、签名不符、没给公钥、包里有链接、包里有 `../`，六种情况全部拒绝且不留版本目录。
- 生成的安装脚本只认自己写死的那一套：把固定地址上的包换掉、并在环境变量里给出与之相符的校验值、签名和另一把公钥，仍然被拒绝。

完整安装默认跳过。运行以下命令可以复验本机回环下载、签名与校验值、Web 构建、原生终端输出和 `ruddan status`。

```sh
MARINA_PACKAGING_E2E=1 node --test install/packaging/test/release.test.mjs
```

若当前 Node 与安装器版本相同，且已有完整 npm 缓存，可另设 `MARINA_PACKAGING_CACHE="$(npm config get cache)"`。用例会把 `_cacache` 复制到独立目录，并要求 npm 离线安装。首次获取 Node 和依赖仍需网络。

## 本地安装复验（2026-12-29）

- 目录安装已经在 macOS 和 Debian 12 arm64 验证。Debian 隔离进程仅有回环地址，使用预置 Node 和 npm 缓存，安装后在新副本里启动真实 PTY。模拟缺少 make 时，旧版本指针保持不变，临时副本已清理。
- Homebrew 的生成脚本已经过独立前缀的实际安装、跨版本升级和卸载。启动器改为比较完整发行清单，同时核对连续执行不会重复安装。参见 [Homebrew 说明](homebrew/README.md)。
- 单文件在 macOS arm64 与 Debian 12 arm64 均经过运行验证。Debian 虚拟机另用 dpkg 安装并卸载了内含同一程序的桌面包。参见[单文件使用说明](single-executable.md)与[桌面验证](../../apps/desktop/README.md)。
- 生成源码包时排除 Tauri 资源、Rust 构建目录、生成的协议文件和 Swift 桌面应用。已有桌面构建不会嵌入源码归档。

## 没有验证或没有做

- **真实的发布地址与真实的发布钥匙**：现在没有。第一次正式发布前要先 `keygen`（离线保管私钥）、公布公钥、定下下载地址。
- Windows x64 和 ARM64 的单文件与当前用户 NSIS 构建已有独立流程。Windows 原生安装、WebView2、服务注册和发行签名仍待验收，详见 [Windows 试验构建](windows/README.md)。
- **自更新**（FR-ENV-13：快照、激活门、回滚）：没做。这里的签名与验签是它的前提。
- 预览版与稳定版两个更新通道（FR-INS-06 的前半）：没做。发布脚本已经带 `--version`，预览版可以用不同的版本号与地址区分。

## 相关说明

- `homebrew/README.md`：tap 的目录结构与发布步骤。
- [Windows 单文件与桌面安装包](windows/README.md)（FR-INS-01）。
- [构建、启动和验证单文件版](single-executable.md)（FR-INS-09）
