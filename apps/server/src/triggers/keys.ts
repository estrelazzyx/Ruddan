import { randomUUID } from 'node:crypto';
import { constants, closeSync, chmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError } from '@marina/contracts';
import { invalid } from '../params.ts';

/** 密钥不进入数据库、诊断和返回值。轮换时用新文件提交，失败时保留旧文件。 */
export class HookKeys {
  private readonly dir: string;
  constructor(root: string) { this.dir = join(root, 'hook-credentials'); }

  private file(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id) || !lstatSync(this.dir).isDirectory()) throw new Error('Invalid key location');
    return join(this.dir, id);
  }

  read(id: string | null) {
    if (id === null) return null;
    try {
      const fd = openSync(this.file(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const s = fstatSync(fd);
        if (!s.isFile() || s.size < 16 || s.size > 256 || (process.platform !== 'win32' && (s.mode & 0o077))) return null;
        const key = readFileSync(fd);
        return key.length === s.size && /^[!-~]{16,256}$/.test(key.toString('utf8')) ? key : null;
      } finally { closeSync(fd); }
    } catch { return null; }
  }

  write(secret: string) {
    if (!/^[!-~]{16,256}$/.test(secret)) invalid('签名密钥需为 16 至 256 个可见 ASCII 字符，不含空格。');
    const id = randomUUID();
    let created = false;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const path = this.file(id);
      if (process.platform !== 'win32') chmodSync(this.dir, 0o700);
      const fd = openSync(path, 'wx', 0o600);
      created = true;
      try { writeFileSync(fd, secret); fsyncSync(fd); }
      finally { closeSync(fd); }
      return id;
    } catch {
      if (created) this.discard(id);
      throw new RpcError('internal', '无法保存 Webhook 密钥，请检查主机目录权限。');
    }
  }

  discard(id: string | null) {
    if (!id) return;
    try { rmSync(this.file(id), { force: true }); }
    catch { console.error('[ruddan] 请检查主机旧 Webhook 密钥文件的清理状态'); }
  }
}
