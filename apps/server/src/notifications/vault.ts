import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { RpcError } from '@marina/contracts';

export type PushVault = {
  get(id: string): Promise<string>;
  save(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
};

function failure() {
  return new RpcError('unavailable', '无法访问 Web Push 凭据。请解锁 macOS 钥匙串或 Linux Secret Service，再重试。');
}

/** 服务名、账号使用固定字符集。秘密只经标准输入传递，不进入命令行、错误或数据库。 */
export function systemVault(environment: string): PushVault {
  const service = 'marina.push.' + createHash('sha256').update(environment).digest('hex').slice(0, 32);
  const mac = process.platform === 'darwin';
  const run = (id: string, command: 'get' | 'save' | 'remove', value?: string) => new Promise<string>((resolve, reject) => {
    if ((!mac && process.platform !== 'linux') || !/^[a-f0-9-]{36}$/.test(id)) return reject(failure());
    const account = ['-s', service, '-a', id];
    const attrs = ['service', service, 'account', id];
    const args = mac
      ? command === 'save' ? ['-i'] : command === 'get' ? ['find-generic-password', ...account, '-w'] : ['delete-generic-password', ...account]
      : command === 'save' ? ['store', '--label=Ruddan Web Push', ...attrs] : [command === 'get' ? 'lookup' : 'clear', ...attrs];
    const proc = execFile(mac ? '/usr/bin/security' : '/usr/bin/secret-tool', args,
      { cwd: '/', timeout: 15000, encoding: 'utf8', maxBuffer: 16384 }, (error, out, err) => {
        if (error && !(command === 'remove' && (mac ? error.code === 44 : error.code === 1 && !err))) reject(failure());
        else resolve(out.trim());
      });
    proc.stdin?.on('error', () => reject(failure()));
    if (value !== undefined) {
      const encoded = 'm1-' + Buffer.from(value).toString('base64url');
      proc.stdin?.end(mac ? ['add-generic-password', ...account, '-w', encoded].join(' ') + '\n' : encoded);
    } else proc.stdin?.end();
  });
  const get = async (id: string) => {
    const value = await run(id, 'get');
    if (!value.startsWith('m1-')) throw failure();
    return Buffer.from(value.slice(3), 'base64url').toString();
  };
  return {
    get,
    async save(id, value) {
      await run(id, 'save', value);
      // security 的交互模式不会可靠地把内部写入错误转成退出码。
      if (await get(id) !== value) throw failure();
    },
    async remove(id) { await run(id, 'remove'); },
  };
}
