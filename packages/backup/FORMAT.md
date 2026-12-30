# Ruddan 备份格式

版本：1（`formatVersion: 1`）。创建：2026-12-11。对应需求 FR-ENV-06。

> **稳定性约定**：这份格式是给用户的承诺——“换工具时能带走会话”。以后只能**追加**（加字段、加文件），不能改已有字段和文件的含义。确实需要不兼容的改动时，把 `formatVersion` 加一；旧版本的工具遇到更新的版本会拒绝恢复，而不是硬恢复。

## 一份备份长什么样

备份可以是一个目录，也可以是它的 `.tar.gz` 打包：

```
manifest.json                 清单
database/marina.db            数据库在备份那一刻的一致性快照
export/<表名>.jsonl           每张表一个文件，一行一条记录
files/…                       数据目录里其余的内容（附件等），原样复制
```

## 不依赖 Ruddan 就能读

导出的每一行都是一个 JSON 对象，键是列名。任何工具都能读：

```sh
# 看某张表有多少条记录
wc -l export/threads.jsonl

# 用 jq 读出所有线程的标题
jq -r '.title' export/threads.jsonl

# 找出包含某句话的消息
grep '登录超时' export/messages.jsonl

# 不想看 JSON，就直接查数据库：任何 SQLite 工具都行
sqlite3 database/marina.db 'SELECT text FROM messages LIMIT 10'
```

表和列的名字由服务端当时的表结构决定，备份工具不假设它们是什么：它把数据库里每一张用户表都导出来。所以“哪张表是对话”要以当时的服务端文档为准；但无论表结构怎么变，数据都在导出里。

## JSONL 的编码规则

JSON 本身不认超出安全范围的整数和二进制，所以有两条约定：

| 数据库里的值 | JSONL 里写成 | 例 |
| --- | --- | --- |
| 安全范围内的整数 | JSON 数字 | `42` |
| 超出安全范围的整数 | 带标记的对象，值是十进制字符串 | `{"$int":"9007199254740993"}` |
| 二进制（BLOB） | 带标记的对象，值是 base64 | `{"$blob":"AQID"}` |
| 文本、小数、空值 | 原样 | `"你好"`、`1.5`、`null` |

表名里如果有文件名不允许的字符，会被换成下划线，并在文件名末尾附上原名的一段哈希，避免两个表撞名。

## manifest.json

```json
{
  "format": "marina-backup",
  "formatVersion": 1,
  "createdAt": "2026-12-11T11:00:00.000Z",
  "appVersion": "0.0.1",
  "sqliteVersion": "3.50.4",
  "tables": { "messages": 128, "threads": 12 },
  "files": [
    { "path": "database/marina.db", "bytes": 81920, "sha256": "…" },
    { "path": "export/messages.jsonl", "bytes": 4096, "sha256": "…" }
  ],
  "excluded": ["marina.db", "marina.db-wal", "marina.db-shm", "log", "run"]
}
```

| 字段 | 含义 |
| --- | --- |
| `format`、`formatVersion` | 固定为 `marina-backup`，以及格式版本 |
| `createdAt` | 快照完成的时刻（UTC） |
| `appVersion`、`sqliteVersion` | 做备份时的应用版本与 SQLite 版本，仅供排查 |
| `tables` | 每张表在快照那一刻的行数 |
| `files` | 备份里每个普通文件的相对路径、大小、SHA256；清单自己不在其中 |
| `excluded` | 数据目录里没有带走的顶层条目 |

## 哪些东西不进备份

- 数据库的临时文件（`marina.db-wal`、`marina.db-shm`、`marina.db-journal`）：它们的内容已经包含在快照里。
- 日志目录、运行时标记（进程号、端口、套接字）：可重建，或不该跨机器带过去。
- 符号链接：它可能指向数据目录之外，恢复时会被写穿。

## 一致性

工具用 SQLite 的 `VACUUM INTO` 获取已提交数据的快照，遇到数据库忙时等待最多 5 秒。JSONL 从同一快照逐行读取、分批写出。附件按文件复制，复制期间的文件变化与 SQLite 事务相互独立。需要精确匹配时请先暂停写入。

在 macOS 和 Linux 上，新建的备份根目录权限为 `0700`，压缩包、数据库、清单和新导出的 JSONL 文件为 `0600` 或更严格。备份可能包含消息、路径和个人配置，转移时请自行保管和加密。用 `ruddan backup export <备份> --out <目录>` 可以校验目录或 `.tar.gz` 后重新导出。建议指定一个新的私有目录。

## 校验

`ruddan backup verify <备份>` 要求清单恰好列出一份 `database/marina.db`，逐条复核文件大小与 SHA256，再检查 SQLite 完整性。校验检查数据与清单是否一致。请只使用来源可信的备份。

## 恢复

- `ruddan restore <备份>` 先校验备份，再停止服务。若首次校验失败，当前服务继续运行。
- 启动器将创建备份和恢复与同一安装的启动操作互斥。恢复工具会重新校验备份，在数据目录旁准备新目录并核对每份文件和数据库。准备前和切换前都检查服务是否停止。
- 目标数据目录里已有的内容**不会删除**，而是整体挪到旁边，名字是 `<数据目录>.before-restore-<时间>`。确认恢复无误后可以手动删除它。
- 若复制或校验失败，旧目录保持原位。切换失败时工具会尝试将旧目录移回。请为新旧两份数据预留磁盘空间。断电或进程被强制结束可能中断两次重命名，此时应先检查旁边的旧目录，再启动服务。
- 只恢复 `database/` 和 `files/`。`export/` 和清单是派生物，不进数据目录。
- 备份的 `formatVersion` 比工具认的新时拒绝恢复。
- 确认结果后运行 `ruddan start`，再用 `marina env status --json` 和 `ruddan thread list --json` 核对环境和线程。

## 局限

- 导出用的是备份当时的表结构。服务端的表结构以后变了，旧备份里的 JSONL 仍然是当时的列名——这正是“不依赖 Ruddan”的含义，但读它的人需要对照当时的文档。
- `.tar.gz` 的打包与解开用的是系统自带的 `tar`。
