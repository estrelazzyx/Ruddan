# Homebrew（FR-INS-01）

本地验证于 2026-12-29 完成。使用 Apple 芯片 Mac、单独的 Homebrew 前缀、临时 tap、私有 Node 24.24.0 和缓存的依赖，实际执行安装、升级、启动和卸载。公开下载地址和官方 tap 尚未发布。

## 做法

- Homebrew 只负责把**程序副本**放进自己的目录（`libexec`），并提供一个入口 `bin/marina`。
- 真正运行的一份仍然装在 `~/.marina`（私有 Node、各版本副本、数据都在那里），由 `install/install.sh` 完成。第一次执行 `ruddan`、或者 Homebrew 升级了 formula 之后，入口脚本先（重新）安装，再转给 `~/.marina/bin/marina`。

`ruddan` 和兼容命令 `marina` 指向同一入口。入口逐字节比较 Cellar 和本机当前版本的 `RELEASE.json`。清单不同或缺少启动器时才执行安装，安装失败则退出。更新 Homebrew 配方后，请再次执行 `ruddan` 让本机副本同步。已有后台服务在下一次重新启动时加载新副本。

`brew uninstall` 会移除 Homebrew 的入口和相应版本。Ruddan 的私有副本、数据和已注册的服务仍由原来的启动器管理。如需停服，在默认路径使用 `~/.marina/bin/ruddan stop`。如曾自定义安装根目录，请替换命令中的路径。

## 发布步骤

1. 建一个仓库，名字必须是 `homebrew-<tap 名>`，例如 `homebrew-ruddan`。
2. 把 `release.mjs build` 生成的 `homebrew/ruddan.rb` 放进 `Formula/` 目录：

   ```
   homebrew-ruddan/
     Formula/
       ruddan.rb
     README.md
   ```

3. 发布后，用户将命令中的组织名替换成真实名称。

   ```sh
   brew install 组织/ruddan/ruddan
   ruddan
   ```

可参考 Homebrew 的 [tap 使用说明](https://docs.brew.sh/Taps) 和 [Formula Cookbook](https://docs.brew.sh/Formula-Cookbook)。

## 发布前配置

- **下载地址**：formula 里的 `url` 指向 `ruddan-<版本>.tar.gz` 的正式地址，必须是 HTTPS。
- **主页**：`homepage` 现在是一个占位地址（`https://example.invalid/ruddan`），正式发布时用 `--homepage` 传进去；`brew audit` 会检查它。

## 已知限制

- 第一次执行 `ruddan` 会联网：下载并校验官方 Node 发行包、装依赖、构建界面，需要几十秒到几分钟。Homebrew 本身不要求机器上有 Node，这一点与直接执行安装脚本一致。
- formula 的 `test do` 只检查 `ruddan help` 的输出里有「Ruddan」，不会真的启动服务端。
- 本机验收使用测试版本 2.0.1 和 2.0.2。两个版本的入口分别对照真实清单，重复执行不重装。升级前后环境标识相同，文件仍在，移除两份 Cellar 副本后私有安装和数据仍可查。单独前缀不属于默认 Homebrew 安装布局，未测试公网发布。
- 运行 `node --test install/packaging/test/homebrew.test.mjs` 可独立检查生成脚本。测试用 Ruby 执行配方模板，再执行生成的 Shell 脚本，覆盖升级、失败中止和参数保留。该用例使用模拟的配方目录接口，无需安装 Homebrew。
