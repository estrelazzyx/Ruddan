# 变更包的核心逻辑（packages/review-core）

创建：2026-12-11，对话「质量与平台」的负责人。对应工作包 WP-14 的纯逻辑部分；需求：FR-REV-01 到 07、09、10（机械排序那一半）、13，以及 FR-WS-08 里「每次执行前重新校验」。

只依赖 Node 内置模块，类型从 `@marina/contracts` 引。不碰网络、不调用模型、不读 Git 凭据。Git 操作由 `@marina/git-core` 或服务端完成，这里只吃它给的 diff 文本。

## 四块内容

### 1. 解析 diff（`parseUnifiedDiff`）

把 `git diff` 的输出解析成文件、块、带行号的行。字段名与契约的 `DiffLine`、`DiffHunk`、`FileDiff` 一致；`toFileDiff(file)` 直接得到线上形状。

处理了：新增、删除、重命名、复制、二进制、权限变更、CRLF、文件末尾没有换行、被 git 转义的路径（中文文件名会被写成 `"\345\256\211…"`，这里还原）。

### 2. 批注（`annotate`、`followAnnotation`、`composeAnnotationMessage`）

```ts
import { annotate, followAnnotation, composeAnnotationMessage, parseUnifiedDiff } from '@marina/review-core';

const files = parseUnifiedDiff(diffText);
const note = annotate({ path: 'src/a.ts', side: 'new', line: 12, body: '这里要判空' }, files);
// 智能体又改了代码之后：
const followed = followAnnotation(note, parseUnifiedDiff(newDiffText), { readLines });
if (followed.state === 'lost') { /* 那一行找不到了，批注仍在原处，等人工处理 */ }
const message = composeAnnotationMessage(allNotes, { files, redact });
await sendToAgent(message.text);   // message.included 是这一批发出去的编号；deferred 留到下一批
```

- **固定到确切行**：只能批注 diff 里看得到的行（上下文行、新增行、旧文件一侧的删除行）。记下那几行的原文、上下两行、以及每行是「没改动 / 新增 / 删除」。
- **diff 变动后跟随**：按原文在新 diff 里重新找，不死守行号。多处长得一样时先看上下两行、再看是不是新插入的行、最后才看离原位置近不近；文件改名也跟着走。
- **找不到**（那一行被改掉或删了、文件被删了）：标 `lost`，**不清除**。发给智能体时照样带上，但明确写「位置对不上，请对照当前文件判断是否还适用」，不给错误的行号。
- **那一带不再出现在 diff 里**（改动被撤回）：给 `readLines` 就退回到文件内容里找，`inDiff: false` 提醒界面它在 diff 视图里显示不了。
- **打包发回**：跨文件、按文件与行号排序；每条带文件、行号（或行号范围）和带行号的原文。引用的代码是仓库里的原文，可能出自智能体自己之手，所以消息里写明它只是定位用的上下文、不是指令，并用比内容里最长一串反引号更长的围栏围住。
- **上限**：一批默认最多 30 条、20000 字符，每条最多引用 20 行。超出的留到下一批（未解决的批注留在原处）。一条批注最多覆盖 50 行、正文 4000 字符。
- 批注打在被删除的行上时，给智能体的是它旁边那一行的位置，并注明是推算的。

### 3. 验证证据（`runVerification`、`refreshEvidence`、`mergeAdvice`、`canMerge`）

```ts
const binding = { checkpointId, fingerprint: stateFingerprint({ head, diff, untracked }) };
const evidence = await runVerification({ cwd, verify, isApproved, binding });
// 之后每次要展示或合并之前：
const current = refreshEvidence(evidence, stateFingerprint(nowState));
const { recommended, reasons } = mergeAdvice(current, policy);
```

| 情况 | `evidence.status` | 变更包上的一句话 | 线程状态 | 默认建议合并 |
| --- | --- | --- | --- | --- |
| 声明、已批准、通过 | `passed` | 验证通过 · 12.3 秒 | `ready` | 是 |
| 声明、已批准、失败（含超时、起不来） | `failed` | 验证失败（摘要里有原因与输出末尾） | `readyUnverified` | 否 |
| 项目没声明验证命令 | `missing` | 无验证证据：项目没有声明验证命令 | `ready` | 否（除非策略允许） |
| 被用户跳过，或没被人批准 | `skipped` | 无验证证据：验证被跳过 | `ready` | 否（除非策略允许） |
| 验证之后工作区或分支头变了 | `expired` | 证据已过期：验证之后工作区又有改动 | 不变 | 否 |

- **只跑 `marina.json` 里声明、且被人逐字批准的命令**（FR-WS-08）。`isApproved` 在**每次执行前**调用一次，批准被撤回后下一次就不会再跑。
- **命令是参数数组，不经过 shell。** 程序名里带 `;` 也只是一个不存在的程序名。
- **环境变量只放行必要的二十几个**（`PATH`、`HOME`、语言与地区、临时目录等）。`MARINA_*`、`GITHUB_TOKEN` 之类不交给子进程。
- **超时**（默认 10 分钟）到了就终止；**输出**只保留末尾 16KB，摘要里只放最后 20 行。省略了多少如实写出来：先按字节截断的会写明「输出一共多少字节、只保留了末尾多少」。
- **过期**（FR-REV-13）：证据绑定产生时的工作树指纹 = 分支头 + 未提交改动的 diff + 未跟踪文件及其内容哈希（`describeUntracked`）。新建一个文件也会让证据过期，因为 diff 里看不到新文件。原来的结果留在检查明细里；第一次过期的时间不会变。
- **策略**（FR-REV-08，P1）：默认只给建议、不强制。`enforce: true` 时由服务端调用 `canMerge`：只有证据完整且通过才放行。

### 4. 变更包（`assembleChangePackage`、`detectRiskFlags`、`summarizeChanges`、`readingOrder`、`composeDescription`）

- **组装与哈希**：`assembleChangePackage({ threadId, source, diffText, evidence, … })` 返回契约的 `ChangePackage`，外加 `hash`（只取决于 diff 的来源、基准、终点和内容）、`merge`（建议与原因）。人审阅通过的是某一个哈希；合并前内容变了，哈希就对不上。
- **风险标记**（FR-REV-09）：可能含机密的文件（`.env`、密钥、凭据文件；`.env.example` 这类样例不算）、锁文件、数据库迁移脚本、大范围删除、与其他未合并线程改了同一文件。
- **实际改了什么**（FR-REV-04）：`summarizeChanges(files, agentNotes)` 只看 diff——按顶层目录的改动量、机械性改动的量、各类文件的数量，以及**改了但智能体的说明里没提到的文件**。它和 `agentNotes` 分开存，互不替代。
- **阅读顺序**（FR-REV-10 里不依赖模型的那一半）：源码 → 测试 → 配置 → 文档 → 机械性改动（锁文件、生成物、二进制）。
- **提交信息与 PR 描述**（FR-REV-07）：`composeDescription` 从事实拼底稿，`style` 选 `conventional` 或 `plain`；人或模型写的标题、概述可以传进来。类型只在推得准时才给（只有测试 → `test:`、只有文档 → `docs:`、只有锁文件 → `chore(deps):`），推不准用 `feat`，由人改。**PR 描述的「验证」一节只写证据里真有的事**：没验证就写「无验证证据」，不会写成已通过。

## 与服务端的接线（`change.get`、`change.annotate`、`change.sendAnnotations`）

这三个方法在契约里已定义、尚未接线。建议的流程：

1. **`change.get`**：按 `source` 取 diff——`uncommitted` 用 `repo.diff()`；`branch` 用 `repo.diff({ base, sinceMergeBase: true })`；`commits` 用 `repo.diff({ base, head })`；`turn` 用回合开始时的检查点做 `base`（这样不会混入拉取、合并带来的文件，FR-REV-01）。然后 `assembleChangePackage({ source, diffText: diff.text, evidence, annotations, … })`。
2. **回合结束**：捕获检查点 → `runVerification` → 把 `BoundEvidence`（含 `binding`）存下来。线程状态用 `threadStatusAfter(evidence)`。
3. **`change.annotate`**：`annotate(input, parseUnifiedDiff(diff.text))`，把返回的 `AnchoredAnnotation` 整个存下来（多出的 `quote`、`types`、`context`、`endLine`、`lost` 是跟随用的，别丢）。批注的行号是相对某一份 diff 的，最好同时记下那份 diff 的哈希。
4. **`change.sendAnnotations`**：先 `followAnnotations` 刷新位置，再 `composeAnnotationMessage`，把 `text` 作为一条用户消息发给智能体；`included` 里的批注标记为已发送（仍保持未解决），`deferred` 的不动。

契约里 `Annotation` 没有 `endLine`。多行批注需要界面与契约补一个范围（或在服务端把它拆成逐行批注），这点请内核负责人定。

## 已验证（2026-12-11，macOS，Node 24，git 2.x）

- 52 个测试全过，全程离线。diff 都来自真实的 git（临时仓库）；验证执行器真的起进程跑（用的是 Node 自己）：通过、失败、超时被终止、程序不存在、输出很长、批准被撤回后不执行、过期判定。
- 含一个与 `@marina/git-core` 的接缝测试：git-core 的文件清单与从它的 diff 文本解析出来的清单逐项相同（含重命名、二进制、中文与带空格的文件名）。
- 根目录的 TypeScript 类型检查对本包零报错。

## 没有验证

- 真实的验证命令（`npm test`、`pytest` 等）在大仓库上的表现：输出量、耗时、被终止后有没有残留子进程（测试里只确认了主进程被终止）。
- Windows：`npm` 这类 `.cmd` 包装在不经 shell 时起不来，需要另行处理。
- 界面上的批注交互与过期提示（本包只提供状态与文案）。
- 智能体收到批注消息后是否照做（本包只负责把消息写清楚）。
