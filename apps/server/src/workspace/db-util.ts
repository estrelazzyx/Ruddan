import type { Db } from '../db.ts';

/**
 * 领域模块的写操作：已经在事务里（编排器裁决命令时）就跟着它一起提交，否则自己开一个。
 * Db 不允许嵌套事务，所以必须先问一句。
 */
export function writeIn<T>(db: Db, fn: () => T): T {
  return db.raw.isTransaction ? fn() : db.transaction(fn);
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
