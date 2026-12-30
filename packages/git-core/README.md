# 本地 Git 操作（packages/git-core）

创建：2026-12-11，对话「质量与平台」的负责人。对应需求：FR-GIT-01（线程内查看 diff、提交、推送、创建 PR 的本地部分）、FR-GIT-02（识别 GitHub、GitLab、Gitee）、FR-GIT-03（令牌不得写入数据库明文或日志）；为 FR-REV-01（diff 的几种来源）提供数据。

只依赖 Node 内置模块。不碰代码托管平台的网络接口（那是 `packages/forge`，待写），也不管工作树与检查点（那是服务端的 workspace 模块）。

## 用法

```ts
import { Repo } from '@marina/git-core';

const repo = await Repo.open('/path/to/worktree');
const status = await repo.status();                       // 分支、领先落后、改动文件
const diff = await repo.diff({ base: 'main', sinceMergeBase: true });  // 这条分支带来的全部改动
await repo.stage(['src/a.ts']);
await repo.commit('修复登录超时');
await repo.push();                                        // 不强推
for (const remote of await repo.remotes()) remote.forge;  // { kind, host, owner, repo, webUrl }
```

底层是 `git(args, options)`：参数数组，不经 shell。

## 安全底线（每条都有测试）

| 底线 | 做法 |
| --- | --- |
| 只跑白名单里的子命令 | `add`、`branch`、`commit`、`diff`、`push`、`fetch`、`pull`、`rev-parse`、`remote` 等 23 个；`credential`、`config`、`reset`、`clean` 等一律拒绝 |
| 不强推、不删远端分支 | `push` 拒绝 `--force`、`-f`、`--force-with-lease`、以 `+` 开头的引用、`--delete`、`--mirror`、`--prune`、`--all` |
| 提交不跳过钩子 | `--no-verify`、`commit -n` 一律拒绝；钩子失败则提交失败（有测试） |
| 不丢弃本地改动 | `checkout`、`switch`、`branch` 拒绝 `--force`、`-B`、`-C`、`-D`、`-M` 等 |
| 命令不经过 shell | 一律 `execFile` 加参数数组；拒绝 `-c`、`--git-dir`、`--work-tree`、`-C` 这类会改变行为的全局参数 |
| 路径限制在仓库内 | 暂存与 diff 的路径先解析成仓库内的相对路径，并放在 `--` 之后；文件名长得像选项也不会被当成选项 |
| 永不等在凭据提示上 | `GIT_TERMINAL_PROMPT=0`；环境变量只放行必要的二十几个，其余（包括各种令牌）不交给子进程 |
| 有超时和输出上限 | 默认 30 秒、8MB；超了就掐掉，并报明原因 |
| 令牌不进日志 | 对外给出的文本里，地址中的凭据和常见令牌（`ghp_…`、`github_pat_…`、`glpat-…`、`sk-…`）一律抹掉 |

参数非法时返回的是**被拒绝的 Promise**（不是同步抛出），调用方一律 `await` 即可。

## diff 的几种来源（FR-REV-01）

| 调用 | 看到的改动 |
| --- | --- |
| `diff()` | 未提交改动：相对最近一次提交，已暂存和未暂存的都算。还没有提交时相对空树 |
| `diff({ staged: true })` | 只看已暂存的 |
| `diff({ base: 'main', sinceMergeBase: true })` | 相对基准分支：从合并基算到工作目录，是这条分支自己带来的全部改动 |
| `diff({ base, head })` | 两个提交之间 |
| 任何一种加 `paths: [...]` | 只看指定路径 |

“本回合改动”由服务端用检查点引用调用 `diff({ base: <检查点> })` 得到，这样不会混入拉取、合并带来的无关文件。

返回 `{ text, files }`：`text` 是统一 diff 的原文（`@marina/review-core` 的 `parseUnifiedDiff` 负责把它解析成带行号的块），`files` 是文件清单：`path`、`oldPath`（重命名或复制的旧路径）、`status`（added / deleted / modified / renamed / copied）、`additions` / `deletions`、`isBinary`。字段名与 `@marina/contracts` 的 `FileDiff` 一致。

> 记录格式提醒：`git diff --numstat -z` 与 `--name-status -z` 在重命名时**先输出旧路径，再输出新路径**（实测 git 2.x）。解析器按这个顺序写，并有单元测试固定。

## 识别托管平台（FR-GIT-02）

`detectForge(address)` 支持 `https://`、`ssh://`、`git@host:owner/repo.git` 三种写法，认出 GitHub、GitLab.com、Gitee、Bitbucket、Azure DevOps、Codeberg；其余主机记为 `other`，但仍然给出所有者、仓库名和网页地址。地址里的凭据不会出现在结果里。

## 已验证（2026-12-11，macOS，git 2.x）

- 14 个测试全过，全程离线：临时仓库加磁盘上的裸仓库做推送，从裸仓库克隆出来核对。
- 根目录的 TypeScript 类型检查对本包零报错。

## 没有验证

- Windows 上的行为（路径分隔符、凭据管理器）。
- 需要 SSH 密钥或凭据助手的真实推送。这里只验证了“不会卡在提示上”，没有验证“能推上去”。
