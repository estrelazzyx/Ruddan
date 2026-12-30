# acp-registry/ — ACP 注册表（FR-PRV-09、15）

看 ACP 注册表的目录，经校验地安装第三方智能体，最后给出一个能交给 ACP 驱动的启动规格。零外部依赖，只用 Node 内置模块。**这个包不执行任何智能体，也不读取任何凭据。**

| 文件 | 内容 |
| --- | --- |
| `src/model.ts` | 目录的形状与校验。第三方内容一律当不可信输入：逐项校验、带长度上限，坏条目单独列出、不拖垮整份目录 |
| `src/distribution.ts` | 本机是哪种“系统-架构”；一个智能体在本机用哪种分发方式（二进制优先，其次 npx，最后 uvx） |
| `src/notice.ts` | “这是第三方代码”的提示（中英文一句对一句）与绑定内容的确认凭据 |
| `src/download.ts` | 有上限的 HTTPS 下载：不跟随跳转，不碰本机与内网地址，边下边算 SHA-256 |
| `src/archive.ts` | 解压 tar / tar.gz：只解出普通文件与目录，其余整包拒绝 |
| `src/registry.ts` | `AcpRegistry`：目录缓存、预览、安装、停用与删除、安装后核对、启动规格 |
| `src/types.ts` | 对外的数据形状（依赖、目录里的一个智能体、装好之后的样子、启动规格）；`toProviderSpec` |
| `src/errors.ts` | 出错原因。都是固定的字符串，调用方按它分支 |

## 它守的几条线

- **只安装“公布了 SHA-256 的二进制分发”**，核对通过才解压。没公布校验和就不装，不降级成“先装了再说”。
- **Ruddan 不替用户跑包管理器。** npx / uvx 分发只给出一句话命令（版本钉死）与提示，由用户自己装好后登记为“自定义的本地 ACP 命令”。这是有意的取舍（FR-PRV-19：始终用用户本机装的程序），不是没做完。
- **安装前必须看过“这是第三方代码”并确认。** 确认凭据绑定到具体内容（智能体、版本、下载地址、校验和、参数、环境变量、目录来源）；任何一项变了，旧确认作废。凭据只在内存里，15 分钟有效，用一次就没了。
- **管理员可以整体禁用**（`policy.registryAgentsEnabled()`，每次现问，改了立即生效）；每个装好的智能体也可以单独停用。
- **注册表条目要过调用方的启动策略**（`launchPolicy`，必填）：不能借参数或环境变量塞进密钥，也不能预填跳过审批的参数。规则只有一处，在 `apps/server/src/providers/policy.ts`，这里不复制。
- **不联网的保证只来自代码路径**：下载只连不带账号密码的 HTTPS 地址；域名解析到回环、内网、链路本地地址就拒绝；不跟随跳转；有大小与时间上限。
- **解压越不出安装目录**：拒绝链接、设备文件、绝对路径、往上走的路径、重复路径；不保留 setuid 这类权限位；条目数、单个文件、总大小都有上限。

## 怎么接

```ts
const registry = new AcpRegistry({
  db,                                   // 服务端的 Db 就满足要求，不需要改 db.ts；表用 ensureSchema 自管
  dataDir,                              // 绝对路径；智能体装在 <dataDir>/acp-agents/<id>/<版本>/
  launchPolicy,                         // 见上；在 apps/server 里用 providers/acp-registry.ts 的 createAcpRegistry()
  policy: { registryAgentsEnabled: () => settings.registryAgentsEnabled },
  fetch, lookup,                        // 可选；测试里换成假的
  platform: { platform, arch, libc? },  // 可选；不给就按当前进程判断
});
```

1. **拿目录**：`await registry.refresh()` 从注册表取；或者 `registry.importIndex(text, { source, url })` 导入一份现成的（离线、管理员下发）。取不到或整体不合法时，原来那份保持不动。`registry.list(query)` 列出每个智能体在本机的分发方式、能不能装、不能装的原因。
2. **装**：`registry.previewInstall(id)` 返回提示（`notice`）与 `confirmToken` → 给人看 → `await registry.install(id, { confirmToken })`。失败时不留下任何东西，已装好的旧版本保持原样。
3. **包管理器分发**：`registry.packageRecipe(id)` 取出钉死版本的命令与提示。
4. **启动**：`registry.launchSpec(id, { verify? })` 给出 `command`（第一个是安装目录里的绝对路径）与 `env`，原样作为 ACP 驱动的 `StartSessionInput`。`verify: true` 会先对一遍安装时的清单。
5. **管**：`setEnabled(id, false)`、`remove(id)`、`verifyInstalled(id)`、`installed()`。

与“提供方实例”之间的接缝在 `apps/server/src/providers/acp-registry.ts`：`registerAgentProvider()` 把一个注册表智能体登记成驱动为 `acp` 的实例（照旧过 `validateInstance`），`resolveAgentProgram()` 负责找程序。

## 哪些核实过，哪些是近似

- **目录的形状：对照过真实注册表**（2026-12-11 23:58 取的那一份，47 条、78 KB）。配上真实的启动策略解析，47 条全部通过。这次对照改了两处：Windows 目标的 `cmd` 用反斜杠写路径（真实目录里就有），原来会把整个条目误拒，现在统一成正斜杠；补上了 `icon` 与 `license_url` 两个字段。其中 14 条有代表性的留作快照 `test/fixtures/registry-snapshot-2026-12-11.json`（字段原样、只裁剪条目数），`src/live-snapshot.test.ts` 拿它对照。
  刷新快照：`curl -o registry.json <REGISTRY_URL>`，再照 `live-snapshot.test.ts` 顶部说的形状重新挑条目。
- **仍然只是近似**：目录以后可能加字段或改写法，快照只代表那一天的 47 条；顶层还有一个 `extensions` 字段，现在忽略不读。
- **压缩包**：tar 与 tar.gz 的解析（ustar、GNU 长文件名、pax 的 path / size 记录）用手写的小归档测过。**没有拿真实的发行包试过**（真实目录里的压缩包地址分布在 9 个主机上，格式没有逐一核对）；zip 不支持。

## 没有做的与已知限制

- **DNS 重绑定**：下载前会核对域名的解析结果，但真正下载时还会再解析一次，两次之间结果可能不同。完整性靠 SHA-256 保证，这一条挡住的是“被引去访问内网的 HTTPS 服务”，挡不住刻意的重绑定。
- **只支持 tar / tar.gz**。zip 报 `unsupported_archive`。
- **Windows 没有验证**：路径规则里为它留了判断，但没有在 Windows 上跑过。
- **“近似”的目录来源**：注册表地址是 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`，可用 `registryUrl` 换。
- **不审查代码**：SHA-256 只证明“拿到的就是注册表公布的那个”。提示里把这一点原样写给了用户。

## 测试

`node --test "packages/acp-registry/src/*.test.ts"`，90 项，不联网、不启动任何智能体：目录解析与校验、分发方式、提示与凭据、解压（含 13 种不安全的归档与 7 种损坏的归档）、下载（含一个真实的本地 HTTP 服务，证明请求根本不会发出去）、完整的安装流程，以及对照真实注册表快照的 4 项。与真实启动策略、真实数据库的集成测试（含拿真实快照过真实策略）在 `apps/server/src/providers/acp-registry.test.ts`。
