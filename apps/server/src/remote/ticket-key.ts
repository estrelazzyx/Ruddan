/**
 * 票据密钥：签发短时票据用的对称密钥（FR-RMT-07）。
 *
 * 存在数据目录里一个只限本用户读的文件里；没有就生成一个。服务重启后必须还是同一把，
 * 否则已签发的票据全部作废（无害：客户端会重新换票，只是多一次往返）。
 * 它不是用户的凭据，不进日志，也不出这台机器。
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'ticket-key';
/** 32 字节的 base64url 长度是 43；只认这一种长度，别的写法一律当作文件损坏。 */
const KEY_LENGTH = 43;

export function loadTicketKey(dataDir: string): string {
  const file = join(dataDir, FILE);
  const read = (): string => readFileSync(file, 'utf8').trim();
  try {
    const key = read();
    if (key.length !== KEY_LENGTH) throw new Error(`${FILE} 的内容不是一个票据密钥`);
    return key;
  } catch (error) {
    // 不存在就生成；读不出来（权限、磁盘故障）或内容不对就报错，不悄悄换一把钥匙。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32).toString('base64url');
  try {
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    // 两个进程同时起步时，后到的那个用先到的写下的那一把。
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return read();
  }
  return key;
}
