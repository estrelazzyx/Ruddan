import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKUP_FORMAT, DATABASE_FILE, FORMAT_VERSION, BackupError, createBackup, exportBackup, restoreBackup, verifyBackup } from './index.ts';

const CONVERSATION = '请帮我修复登录超时的 bug';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'marina-backup-test-'));
}

function backupPath(t: TestContext, archive = false): string {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, archive ? 'backup.tar.gz' : 'backup');
}

/** 造一个数据目录：开着 WAL 的数据库、附件、日志和运行时文件。返回一个保持打开的连接，模拟正在运行的服务端。 */
function makeDataDir(dir: string): DatabaseSync {
  mkdirSync(join(dir, 'attachments', 'thread-1'), { recursive: true });
  mkdirSync(join(dir, 'log'));
  mkdirSync(join(dir, 'run'));
  writeFileSync(join(dir, 'attachments', 'thread-1', 'screenshot.txt'), 'a screenshot');
  writeFileSync(join(dir, 'log', 'server.log'), 'something happened');
  writeFileSync(join(dir, 'run', 'server.port'), '43210\n');
  const db = new DatabaseSync(join(dir, DATABASE_FILE));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE threads (id INTEGER PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL
    );
    CREATE TABLE edge (id INTEGER PRIMARY KEY, huge INTEGER, payload BLOB);
  `);
  db.prepare('INSERT INTO threads (id, title, created_at) VALUES (?, ?, ?)').run(1, '修复登录超时', '2026-12-11T10:00:00.000Z');
  db.prepare('INSERT INTO messages (thread_id, role, text) VALUES (?, ?, ?)').run(1, 'user', CONVERSATION);
  db.prepare('INSERT INTO messages (thread_id, role, text) VALUES (?, ?, ?)').run(1, 'assistant', '好的，我先看一下相关代码。');
  db.prepare('INSERT INTO edge (id, huge, payload) VALUES (?, ?, ?)').run(1, 9007199254740993n, new Uint8Array([1, 2, 3]));
  return db;
}

test('导出：任何通用工具都能直接读出对话文本与元数据，不依赖 Ruddan', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  try {
    const { out } = createBackup({ dataDir: dir, out: backupPath(t) });
    if (process.platform !== 'win32') {
      assert.equal(statSync(out).mode & 0o077, 0, '备份目录仅本人可访问');
      assert.equal(statSync(join(out, 'export/messages.jsonl')).mode & 0o077, 0, '对话导出文件仅本人可读写');
    }
    const lines = readFileSync(join(out, 'export', 'messages.jsonl'), 'utf8').trimEnd().split('\n');
    const records = lines.map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[0].text, CONVERSATION);
    assert.equal(records[0].role, 'user');
    assert.equal(records[0].thread_id, 1, '普通整数仍然是 JSON 数字');

    const edge = JSON.parse(readFileSync(join(out, 'export', 'edge.jsonl'), 'utf8'));
    assert.deepEqual(edge.huge, { $int: '9007199254740993' }, '超出安全范围的整数不丢精度');
    assert.deepEqual(edge.payload, { $blob: 'AQID' }, '二进制写成 base64');

    const threads = JSON.parse(readFileSync(join(out, 'export', 'threads.jsonl'), 'utf8'));
    assert.equal(threads.title, '修复登录超时');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('一致性：别的连接正在写入时做备份，快照仍是完整一致的一个时刻', { timeout: 30000 }, async () => {
  const root = tempDir();
  const dir = join(root, 'source');
  const out = join(root, 'backup');
  const db = makeDataDir(dir);
  db.close();
  const database = join(dir, DATABASE_FILE);

  // 一个独立的进程持续写入，模拟正在工作的服务端；一直写到被停掉为止。
  const writerScript = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout = 5000');
    const insert = db.prepare('INSERT INTO messages (thread_id, role, text) VALUES (2, ?, ?)');
    let id = 0;
    const tick = () => {
      for (let i = 0; i < 200; i += 1) insert.run('user', 'message ' + (id += 1));
      setImmediate(tick);
    };
    tick();
  `;
  const live = new DatabaseSync(database, { readOnly: true });
  const count = live.prepare('SELECT COUNT(*) AS total FROM messages');
  const writer = spawn(process.execPath, ['--input-type=module', '-e', writerScript, database], { stdio: 'ignore' });
  // 进程已经启动不代表事务已经提交。两次都等到独立读连接看见比基线更多的行。
  const waitForWrite = async (baseline: number) => {
    const end = performance.now() + 10000;
    while (Number(count.get()?.total) <= baseline) {
      assert.ok(writer.exitCode === null && writer.signalCode === null, '写入进程提前退出');
      assert.ok(performance.now() < end, '写入进程未在限定时间内提交新消息');
      await delay(10);
    }
  };
  try {
    await waitForWrite(2);
    const { manifest } = createBackup({ dataDir: dir, out });

    const snapshot = new DatabaseSync(join(out, 'database', DATABASE_FILE), { readOnly: true });
    try {
      const { total } = snapshot.prepare('SELECT COUNT(*) AS total FROM messages').get() as { total: number };
      const { last } = snapshot.prepare('SELECT MAX(id) AS last FROM messages').get() as { last: number };
      assert.ok(total > 2, '备份发生时，另一个连接已经在写入');
      assert.equal(total, last, '没有缺行，也没有半截事务');
      assert.equal(manifest.tables.messages, total);
      assert.equal((snapshot.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok');
    } finally {
      snapshot.close();
    }
    // 备份之后那个连接还在继续写。
    await waitForWrite(manifest.tables.messages);
  } finally {
    live.close();
    if (writer.exitCode === null && writer.signalCode === null) {
      const exited = once(writer, 'exit');
      writer.kill();
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('不进备份的东西：数据库的临时文件、日志、运行时标记、符号链接', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  try {
    assert.ok(existsSync(`${join(dir, DATABASE_FILE)}-wal`), '前提：WAL 文件此刻存在');
    const { out, manifest } = createBackup({ dataDir: dir, out: backupPath(t) });
    const paths = manifest.files.map((file) => file.path);
    assert.ok(paths.includes(`database/${DATABASE_FILE}`));
    assert.ok(paths.includes('files/attachments/thread-1/screenshot.txt'), '附件被带走');
    for (const path of paths) {
      assert.ok(!/-(wal|shm|journal)$/.test(path), `不该有 ${path}`);
      assert.ok(!path.startsWith('files/log/') && !path.startsWith('files/run/'), `不该有 ${path}`);
    }
    assert.ok(manifest.excluded.includes('log') && manifest.excluded.includes('run'));
    assert.ok(manifest.excluded.some((name) => name.endsWith('-wal')), 'WAL 文件被明确排除');
    assert.deepEqual(readdirSync(join(out, 'files')), ['attachments']);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('校验：内容被改动一个字节就能发现', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  try {
    const out = backupPath(t);
    createBackup({ dataDir: dir, out });
    assert.equal(verifyBackup(out).ok, true);

    const file = join(out, 'database', DATABASE_FILE);
    const bytes = readFileSync(file);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 0x01;
    writeFileSync(file, bytes);
    const report = verifyBackup(out);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((problem) => problem.includes(`database/${DATABASE_FILE}`)));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('校验：导出文件被改也算问题', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  try {
    const out = backupPath(t);
    createBackup({ dataDir: dir, out });
    const file = join(out, 'export', 'threads.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').replace('修复', '破坏'));
    const report = verifyBackup(out);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((problem) => problem.includes('export/threads.jsonl')));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清单里指向备份之外的路径不会被读取', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  try {
    const out = backupPath(t);
    createBackup({ dataDir: dir, out });
    const manifestPath = join(out, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.files.push({ path: '../outside.txt', bytes: 3, sha256: '0'.repeat(64) });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const report = verifyBackup(out);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((problem) => problem.includes('备份之外')));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复：到一个新目录，数据与备份一致；原来的数据被整体保留', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  const out = backupPath(t);
  createBackup({ dataDir: dir, out });
  // 备份之后再改动数据：恢复后应该是备份时的状态，而改动的这一份被保留在旁边。
  db.prepare('INSERT INTO messages (thread_id, role, text) VALUES (1, ?, ?)').run('assistant', '备份之后才写的');
  db.close();

  const result = restoreBackup({ backup: out, dataDir: dir });
  try {
    assert.equal(result.restoredTo, dir);
    assert.ok(result.keptOldDataAt && existsSync(result.keptOldDataAt), '旧数据保留在旁边');
    assert.equal(statSync(dir).mode & 0o777, 0o700);

    const restored = new DatabaseSync(join(dir, DATABASE_FILE), { readOnly: true });
    try {
      const { total } = restored.prepare('SELECT COUNT(*) AS total FROM messages').get() as { total: number };
      assert.equal(total, 2, '恢复到备份那一刻');
      assert.equal((restored.prepare('SELECT text FROM messages WHERE id = 1').get() as { text: string }).text, CONVERSATION);
    } finally {
      restored.close();
    }
    assert.equal(readFileSync(join(dir, 'attachments', 'thread-1', 'screenshot.txt'), 'utf8'), 'a screenshot');
    assert.ok(!existsSync(join(dir, 'export')), '导出是派生物，不进数据目录');

    const kept = new DatabaseSync(join(result.keptOldDataAt, DATABASE_FILE), { readOnly: true });
    try {
      const { total } = kept.prepare('SELECT COUNT(*) AS total FROM messages').get() as { total: number };
      assert.equal(total, 3, '被替换掉的那份数据完好无损');
    } finally {
      kept.close();
    }
    rmSync(result.keptOldDataAt, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-ENV-06 多批 JSONL 保留每行原文和顺序，空表不产生空行', t => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = makeDataDir(dir);
  const value = (id: number) => (id === 837 ? '长'.repeat(100_000) : '分批行'.repeat(32)) + '\n编号' + id;
  try {
    db.exec('CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE empty_table (id INTEGER); BEGIN');
    const write = db.prepare('INSERT INTO records VALUES (?, ?)');
    for (let id = 1; id <= 2400; id++) write.run(id, value(id));
    db.exec('COMMIT');
  } finally { db.close(); }
  const out = backupPath(t);
  const { manifest } = createBackup({ dataDir: dir, out });
  assert.equal(manifest.tables.records, 2400);
  assert.equal(manifest.tables.empty_table, 0);
  assert.equal(statSync(join(out, 'export', 'empty_table.jsonl')).size, 0);
  const rows = readFileSync(join(out, 'export', 'records.jsonl'), 'utf8').split('\n');
  assert.equal(rows.pop(), '');
  assert.equal(rows.length, 2400);
  rows.forEach((row, index) => assert.equal(row, JSON.stringify({ id: index + 1, body: value(index + 1) })));
  assert.equal(verifyBackup(out).ok, true);
});

test('FR-ENV-06 复制期间服务重新启动时终止切换且清理暂存文件', t => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'data');
  makeDataDir(dir).close();
  const out = join(root, 'saved');
  createBackup({ dataDir: dir, out });
  const path = join(dir, 'attachments/thread-1/screenshot.txt');
  writeFileSync(path, '当前内容');
  let checks = 0;
  assert.throws(() => restoreBackup({ backup: out, dataDir: dir, isRunning: () => ++checks >= 2 }),
    (error: unknown) => error instanceof BackupError && error.code === 'running');
  assert.equal(checks, 2);
  assert.equal(readFileSync(path, 'utf8'), '当前内容');
  assert.deepEqual(readdirSync(root).sort(), ['data', 'saved']);
});

test('FR-ENV-06 还原前已备齐文件，备份恰好存放在原数据目录下时也能恢复', () => {
  const root = tempDir();
  const dir = join(root, 'data');
  try {
    mkdirSync(dir);
    makeDataDir(dir).close();
    const backup = join(dir, 'saved');
    createBackup({ dataDir: dir, out: backup });
    const path = 'attachments/thread-1/screenshot.txt';
    writeFileSync(join(dir, path), 'newer');
    const result = restoreBackup({ backup, dataDir: dir });
    assert.equal(readFileSync(join(dir, path), 'utf8'), 'a screenshot');
    assert.equal(readFileSync(join(result.keptOldDataAt, path), 'utf8'), 'newer');
    assert.equal(verifyBackup(join(result.keptOldDataAt, 'saved')).ok, true);
    assert.ok(!readdirSync(root).some(name => name.startsWith('.marina-restore-')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FR-ENV-06 缺少数据库记录的备份校验失败，原数据不动', () => {
  const root = tempDir();
  try {
    const dir = join(root, 'data');
    mkdirSync(dir);
    makeDataDir(dir).close();
    const backup = join(root, 'saved');
    createBackup({ dataDir: dir, out: backup });
    const manifest = join(backup, 'manifest.json');
    const data = JSON.parse(readFileSync(manifest, 'utf8'));
    data.files = data.files.filter((file: { path: string }) => file.path !== 'database/' + DATABASE_FILE);
    writeFileSync(manifest, JSON.stringify(data));
    assert.equal(verifyBackup(backup).ok, false);
    assert.throws(() => exportBackup(backup, join(root, 'bad-export')), /marina.db/);
    assert.throws(() => restoreBackup({ backup, dataDir: dir }), /marina.db/);
    assert.deepEqual(readdirSync(root).sort(), ['data', 'saved']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('恢复：服务端在运行时拒绝，且不改动任何数据', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  const target = tempDir();
  try {
    const out = backupPath(t);
    createBackup({ dataDir: dir, out });
    assert.throws(
      () => restoreBackup({ backup: out, dataDir: target, isRunning: () => true }),
      (error: unknown) => error instanceof BackupError && error.code === 'running',
    );
    assert.deepEqual(readdirSync(target), [], '目标目录没有被碰');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test('恢复：备份的格式版本更新时拒绝', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  const target = tempDir();
  try {
    const out = backupPath(t);
    createBackup({ dataDir: dir, out });
    const manifestPath = join(out, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.formatVersion = FORMAT_VERSION + 1;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    assert.throws(
      () => restoreBackup({ backup: out, dataDir: target }),
      (error: unknown) => error instanceof BackupError && error.code === 'newer-format',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test('备份可以打成 .tar.gz，校验和恢复同样适用；已存在的目标不被覆盖', t => {
  const dir = tempDir();
  const db = makeDataDir(dir);
  const target = tempDir();
  try {
    const out = backupPath(t, true);
    const { manifest } = createBackup({ dataDir: dir, out });
    assert.equal(manifest.format, BACKUP_FORMAT);
    assert.ok(existsSync(out) && statSync(out).isFile());
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o077, 0, '压缩备份仅本人可读写');
    assert.equal(verifyBackup(out).ok, true);
    const jsonl = join(target, 'jsonl');
    assert.deepEqual(exportBackup(out, jsonl), manifest.tables);
    assert.ok(readFileSync(join(jsonl, 'messages.jsonl'), 'utf8').includes(CONVERSATION));
    const result = restoreBackup({ backup: out, dataDir: join(target, 'data') });
    assert.equal(existsSync(join(result.restoredTo, DATABASE_FILE)), true);
    assert.throws(
      () => createBackup({ dataDir: dir, out }),
      (error: unknown) => error instanceof BackupError && error.code === 'exists',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});
