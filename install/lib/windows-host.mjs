// Windows 没有可用的 Unix 停服信号。以运行目录中的独占写事务标记服务生命周期，
// 用同一目录的停止请求让服务自行关闭，避免复用的进程号误伤其他程序。
import { existsSync, rmSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const database = home => join(home, 'run', 'windows-owner.sqlite');
const request = (home, pid) => join(home, 'run', 'stop-' + pid);

export function hasWindowsOwner(home, pid, version) {
  const file = database(home);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !existsSync(file)) return false;
  let db;
  try {
    db = new DatabaseSync(file);
    const row = db.prepare('SELECT pid,version FROM owner WHERE id = 1').get();
    if (row?.pid !== pid || (version && row.version !== version)) return false;
    try {
      db.exec('BEGIN IMMEDIATE');
      return false; // 事务已经释放，即使文件里还有上次的 PID 也不算正在运行。
    } catch (error) {
      return error.errcode === 5; // SQLITE_BUSY
    }
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function holdWindowsOwner(home, version, shutdown) {
  const file = request(home, process.pid);
  const db = new DatabaseSync(database(home));
  let watcher;
  try {
    db.exec('CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY,pid INTEGER,version TEXT)');
    db.prepare('INSERT OR REPLACE INTO owner VALUES(1, ?, ?)').run(process.pid, version);
    db.exec('BEGIN IMMEDIATE');
    rmSync(file, { force: true });
    let requested = false;
    function check() {
      if (requested || !existsSync(file)) return;
      requested = true;
      shutdown();
    }
    watcher = watch(join(home, 'run'), { persistent: false }, check);
    watcher.on('error', check);
    const fallback = setInterval(check, 2000).unref();
    return () => {
      clearInterval(fallback);
      watcher.close();
      db.close();
      rmSync(file, { force: true });
    };
  } catch (error) {
    watcher?.close();
    db.close();
    throw error;
  }
}

export function stopWindowsOwner(home, pid) {
  if (!hasWindowsOwner(home, pid)) throw new Error('当前服务已经退出或不属于这个安装目录');
  try {
    writeFileSync(request(home, pid), '', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}
