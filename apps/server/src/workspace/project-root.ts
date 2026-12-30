/**
 * 项目的标识就是它根目录的真实路径（FR-THR-01）。
 * 同一个目录有好几种写法：macOS 上 /var 是 /private/var 的链接，另有尾斜杠、相对路径、符号链接。
 * 凡是按“项目”存取的东西——已批准的命令、项目级的默认模式——一律用这里的规范形式当键。
 * 不然用另一种写法批准的命令会查不到（安装就一直等着），或者同一份批准存出两份。
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export function canonicalProjectRoot(projectRoot: string): string {
  const absolute = resolve(projectRoot);
  try {
    return realpathSync(absolute);
  } catch {
    // 目录此刻不在（比如刚被移走）：先按绝对路径算，目录回来后还是同一个键。
    return absolute;
  }
}
