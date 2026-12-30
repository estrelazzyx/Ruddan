# 红线扫描（evals/security）

创建：2026-12-11，对话「质量与平台」的负责人。只报告，不改任何代码。

## 用法

```sh
node marina/evals/security/scan.mjs              # 扫描整个 marina/
node marina/evals/security/scan.mjs --json       # 机器可读
node marina/evals/security/scan.mjs --root <目录> # 只扫某个目录
node --test marina/evals/security/scan.test.mjs  # 扫描器自己的测试
```

退出码：有未认可的“严重”命中时为 1，其余为 0。

## 它查什么

逐行匹配源码里的“线索”。命中只说明这里需要有人看一眼，不是结论。

| 级别 | 规则 | 依据 |
| --- | --- | --- |
| 严重 | 读取或提到官方 CLI 的凭据 | 平台红线 |
| 严重 | 预填或默认传跳过审批的参数 | 平台红线 |
| 严重 | 多账号池化或轮换 | 平台红线 |
| 严重 | 写死的密钥 | — |
| 严重 | 默认权限模式不是监督 | 平台红线、FR-PRM |
| 严重 | 监听所有网络接口 | FR-ENV-05 |
| 严重 | 动态执行代码（`eval`、`new Function`） | 智能体的输出不可信 |
| 严重 | 关闭传输层证书校验 | FR-RMT-15 |
| 需人工确认 | 按厂商名做分支（适配器包里除外） | DP-3 |
| 需人工确认 | 疑似伪造权限应答 | DP-3 |
| 需人工确认 | 出现 `fullAccess` / `auto` 的模式取值 | 核对它不是默认值 |
| 需人工确认 | 硬编码的遥测或分析地址；遥测默认开启 | 第 9 章 |
| 需人工确认 | 日志里可能带出密钥 | FR-RMT-04 |
| 需人工确认 | 字符串拼命令、开 shell、从 `child_process` 导入 `exec` | 命令不经过 shell |
| 需人工确认 | `Math.random()`；非回环地址的明文 HTTP | 安全用途要用密码学随机源；FR-RMT-15 |
| 建议 | 弱哈希 | 校验用 SHA-256 |

另外会列出依赖里带安装脚本的包，供逐个确认用途。

## 测试文件降一级

测试和夹具里会合法地出现被禁止的字符串（比如断言它会被拒绝），所以这些文件里的“严重”降为“需人工确认”。

## 认可一处命中

确认没有问题的，在命中那一行或它上面两行内写注释，规则编号和理由都不能少：

```ts
// security-allow(skip-permissions): 这是拦截名单，断言这些参数会被拒绝
const BLOCKED = ['--dangerously-skip-permissions'];
```

扫描器会把它记为“已认可”，不再报出来。理由是给以后读代码的人看的。

## 局限

- 这是逐行的正则匹配，查不了跨行的逻辑，也证明不了“没有问题”；它只能把该看的地方找出来。
- 只扫 `marina/` 下 `node_modules`、`dist`、`build`、`.data` 之外的 `.ts .tsx .js .mjs .cjs .sh .swift .plist` 文件。
- 接口面的探测（目录穿越、未配对调用、监听地址的运行时验证）不在这里，见 `docs/security-review.md`（待写）。
