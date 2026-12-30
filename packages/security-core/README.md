# @marina/security-core

安全边界原语。纯库，只依赖 Node 内置模块，不监听端口、不碰数据库。

状态（2026-12-12）：五块都已实现，有测试；**还没有接进服务端**，接线归服务端内核负责人。下面「已知限制」都是实际存在的。

## 导出

| 需求 | 导出 | 做什么 |
| --- | --- | --- |
| FR-SEC-04 | `resolveInside`、`writeFileInside`、`openInsideRoot`、`canonicalPath`、`isInside`、`ConfineError` | 写入限定在工作区根之内，含符号链接 |
| FR-SEC-04 | `createReadScope` | 读取范围单独授权：默认只有工作区根可读 |
| FR-SEC-05 | `signResource`、`verifyResource`、`createResourceKey` | 签名资源地址，只对一个文件有效，到期失效 |
| FR-SEC-03、7.5 | `createRedactor`、`maskKnownSecrets`、`redactSocketAddress` | 日志、错误信息、套接字地址脱敏 |
| FR-WS-09 | `AttachmentStore` | 附件存放在项目目录之外 |
| FR-SEC-02 | `checkLinkUrl`、`checkImageUrl`、`classifyPreview`、`previewHeaders`、`PREVIEW_ISOLATION`、`mayExposeBridge` | 不可信内容的边界：链接放行、文件预览分级、HTML 预览的隔离要求、桌面桥接只给应用主框架 |

这一块不依赖 Node 的模块，Web 可以从不带 Node 模块的子路径直接引：

```ts
import { checkLinkUrl, classifyPreview } from '@marina/security-core/untrusted';
```

## 路径解析的规则

- 逐段解析，遇到符号链接就地取真实路径，再处理后面的 `..`。所以 `link/../x` 里的 `..` 指的是链接目标所在的目录，和内核一致。
- 符号链接指向根内就放行（写到它指向的文件），指向根外就拒绝，悬空的也拒绝。
- 系统级的链接不会误判：macOS 的 `/tmp`、`/var` 是真实路径的符号链接，根写成哪一种都认得。
- 越界抛 `ConfineError`，`code` 是 `E_ESCAPE_ROOT`、`E_NOT_DIRECTORY`、`E_SYMLINK_LAST_HOP`、`E_NOT_REGULAR_FILE` 之一。

`writeFileInside` 的写入顺序：解析路径，用 `O_NOFOLLOW` 打开，确认是普通文件，再解析一次路径并核对 inode，最后才截断并写入。
这样「解析之后路径被换成符号链接」的情况会被拒绝，根外的同名文件也不会被截断，本次新建的文件会删掉。

## 服务端在哪里调用

1. **工作区写入**：Ruddan 自己往工作区里写文件（批注、`marina.json` 等）时走 `writeFileInside(workspaceRoot, 相对路径, 数据)`。
2. **文件读取与预览**：Web 界面的文件查看器、附件下载，先用 `createReadScope({ workspaceRoot, grantedRoots }).assertReadable(path)`。
3. **资源地址**：给浏览器的单文件地址用 `signResource(key, { fileId, expiresAt })` 签发，处理请求时 `verifyResource(key, token, { fileId })`。密钥用 `createResourceKey()` 生成，随环境身份保管，不落日志。
4. **日志出口**：结构化日志、错误响应、诊断包导出前统一过 `redactor.redact(value)`。交给提供方的每个密钥都用 `redactor.add(secret)` 登记过。
5. **附件上传**：`new AttachmentStore({ root: join(dataDir, 'attachments'), projectDir })`，`put` 之后只把 `id` 交给前端和事件。`pathFor` 的结果不要写进事件，也不要交给智能体。

## 不可信内容的边界

智能体输出、渲染出来的 Markdown、HTML 预览、文件预览一律当作不可信内容：不得在应用的源里执行脚本，不得触达桌面桥接或服务端接口。

- **链接只认 http、https、mailto 与站内相对地址**（`checkLinkUrl`）。`javascript:`、`data:`、`file:` 这类协议，以两个斜杠开头的协议相对地址，带用户名密码的地址，以及解析不了的地址，一律拒绝。
  判断之前先按浏览器的方式规范化：去掉制表符、回车、换行和两端的控制字符，解开 HTML 实体（只解一遍，与 Markdown 渲染器一致），反斜杠当斜杠。
  所以 `java\tscript:`、`&#106;avascript:`、`\evil.example`、`https://某站@另一个站/` 这些拆开写或伪装的都过不去。
- **图片地址**（`checkImageUrl`）另外放行位图的 data 地址；SVG 与网页的 data 地址不放行。
- **文件预览分五级**（`classifyPreview`），拿不准时往严的这边落：

  | 级别 | 哪些文件 | 怎么显示 |
  | --- | --- | --- |
  | `text` | 文本、源码、脚本；没有扩展名但内容是文本的 | 当纯文本显示，一律按 `text/plain` 给浏览器 |
  | `image` | 位图，**文件头核对过**的 | 当图片显示，类型取文件头认出来的那个 |
  | `sandboxed` | 网页、SVG | 放进隔离的框架里显示，要求见下面 |
  | `download` | 文档、压缩包；扩展名与内容不符的；没有文件头可核对的图片；认不出的二进制 | 只作为附件下载 |
  | `blocked` | 打开就会执行的文件（可执行文件、安装包、脚本容器）、存成一个文件的网页 | 不预览，界面上提示 |

  取的是真正的扩展名（小写，结尾的点和空格不算），最后一个说了算：`x.png.html` 是网页，`x.html.png` 要核对文件头。
- **隔离要求**（`PREVIEW_ISOLATION`）：`sandbox` 一个令牌都不许加。`allow-scripts` 会让不可信内容执行脚本；`allow-same-origin` 会让它拿到应用的源；
  两个一起加等于没有沙箱。`previewHeaders` 给出每个级别该带的响应头：类型不看文件自己声明的，一律按判定给，并且都带 `nosniff`。
- **桌面桥接只交给应用自己的主框架**（`mayExposeBridge`）：子框架、带 sandbox 的框架（隔离的预览是匿名源）、别的源都拿不到。

在哪里用：

1. **Web 渲染智能体输出**：每个链接、每张图片的地址先过 `checkLinkUrl` / `checkImageUrl`；不通过的去掉链接，要提示就用 `LINK_REJECTION_TEXT`。
   这是兜底，不替代渲染库自带的过滤，也不替代「不渲染原始 HTML」这条规矩。
2. **服务端的预览接口**：读文件开头 16 个字节，`classifyPreview({ name, head })`，按 `previewHeaders` 的结果设置响应头。
   `download` 与 `blocked` 都当附件给；`sandboxed` 的内容只能在满足 `PREVIEW_ISOLATION` 的框架里显示。
3. **桌面壳**：把桥接交给一个框架之前先问 `mayExposeBridge`。

## 已知限制

- **硬链接**：工作区里如果有指向根外文件的硬链接，写入限定拦不住。路径在根内，文件在别处。
- **建目录时的竞态**：`writeFileInside(..., { mkdir: true })` 逐级建目录时，最近的那级已存在目录如果在那一刻被换成链接，建出来的目录可能落在根外。
- **读取授权只返回路径**：调用方随后自己读文件，这之间有竞态。需要文件描述符级别的保证时用 `openInsideRoot`。
- **只按 POSIX 路径实现**：Windows 的盘符、反斜杠、大小写规则没有适配。
- **形态识别是尽力而为**：可靠的是登记已知密钥之后的精确掩码；`sk-…`、`ghp_…`、`Bearer …` 这些形态只是兜底，认不出新形态，也可能多掩。
- **附件预算在内存里计数**：假定一个数据目录只有一个服务端进程。崩溃时留下的 `.tmp` 文件不计入预算，也不会被自动清理。
- **附件目录与项目目录不能互相包含**：开发期如果把数据目录放在仓库里（`marina/.data`），再把 Ruddan 自己当项目打开，附件存储会拒绝创建。这时要把附件根指到项目之外。
- **链接规则认不出仿冒的域名**：`xn--` 写法的形似域名、`github-login.example.com` 这类，只能靠用户自己看。它防的是「点一下就执行脚本」，不是钓鱼。
- **HTML 预览靠隔离，不靠清洗**：这里不修改、不过滤网页内容。底线是空的 sandbox 与 CSP；更稳妥的做法是把预览放在与应用不同的源上，那要服务端与桌面壳来定，这里只给出了判断桥接能不能给的规则。
- **预览分级只看扩展名和文件开头**，不查内容里有没有恶意东西。它的保证是「按判定的类型给浏览器，并带 `nosniff`」，不是「这个文件是安全的」。
- **没有在真实的浏览器里验证过**：sandbox、CSP、`nosniff` 的效果只有测试断言了取值，没有对着真的页面试。

## 验证

```sh
cd marina
npx tsc -p packages/security-core/tsconfig.json
node --test "packages/security-core/**/*.test.ts"
```

2026-12-12 实测：类型检查 0 个错误，45 个测试连跑三遍全部通过（路径限定 15、脱敏 9、签名地址 5、附件 6、不可信内容 10）。
测试只在本机 macOS 上跑过，Linux 上 `/tmp` 不是符号链接、文件系统可能区分大小写，行为会略有不同（对应的用例会自动跳过）。
