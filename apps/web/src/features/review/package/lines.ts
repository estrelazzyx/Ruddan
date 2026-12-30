import type { FileDiff } from '../../../lib/transport.ts';

export type ChangeLine = FileDiff['hunks'][number]['lines'][number];
export type ParallelRow = [ChangeLine | null, ChangeLine | null];

/** 原文和新文按同一段修改内的顺序并排。不能跨过未改动的行配对。 */
export function parallelLines(lines: readonly ChangeLine[]): ParallelRow[] {
  const rows: ParallelRow[] = [];
  let old: ChangeLine[] = [];
  let next: ChangeLine[] = [];
  const flush = () => {
    const limit = Math.max(old.length, next.length);
    for (let i = 0; i < limit; i++) rows.push([old[i] ?? null, next[i] ?? null]);
    old = [];
    next = [];
  };
  for (const item of lines) {
    if (item.type === 'add') next.push(item);
    else if (item.type === 'del') old.push(item);
    else {
      if (next.length || old.length) flush();
      rows.push([item, item]);
    }
  }
  flush();
  return rows;
}
