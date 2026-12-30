import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export interface EnvironmentIdentity {
  id: string;
  name: string;
}

const FILE = 'environment.json';

/** 环境标识持久且唯一，重启和更换网络地址后保持不变（FR-ENV-02）。 */
export function loadOrCreateEnvironment(dataDir: string): EnvironmentIdentity {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, FILE);
  const stored = readIdentity(file);
  if (stored !== null) return stored;
  const created: EnvironmentIdentity = { id: randomUUID(), name: hostname() };
  // 先写临时文件再改名，避免写到一半崩溃留下残缺的标识。
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(created, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return created;
}

/** 读出已保存的标识；文件不存在或内容残缺时返回 null。 */
function readIdentity(file: string): EnvironmentIdentity | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // 读不出来（权限、磁盘故障）不能当成没有，否则会把好的标识覆盖掉。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(text) as Partial<EnvironmentIdentity>;
    if (typeof parsed.id === 'string' && parsed.id.length > 0) {
      return { id: parsed.id, name: typeof parsed.name === 'string' && parsed.name ? parsed.name : hostname() };
    }
  } catch {
    // 内容不是合法的标识：按损坏处理，重新生成一个，启动不受影响。
  }
  return null;
}
