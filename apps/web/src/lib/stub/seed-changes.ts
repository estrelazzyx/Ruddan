import type { ChangePackage, DiffHunk, DiffLine } from '../transport.ts';

/**
 * 按顺序把 [类型, 文本] 列表变成一个 hunk，并给行编上号。
 */
function hunk(oldStart: number, newStart: number, spec: readonly [DiffLine['type'], string][]): DiffHunk {
  let oldNo = oldStart;
  let newNo = newStart;
  const lines: DiffLine[] = spec.map(([type, text]) => ({
    type,
    oldNo: type === 'add' ? null : oldNo++,
    newNo: type === 'del' ? null : newNo++,
    text,
  }));
  return {
    oldStart,
    newStart,
    oldLines: lines.filter((line) => line.type !== 'add').length,
    newLines: lines.filter((line) => line.type !== 'del').length,
    lines,
  };
}

/** 每个演示环境使用独立的变更包，批注和证据不会串到下一次会话。 */
export function seedChanges(at: (minutesAgo: number) => number): Record<string, ChangePackage> {
  return {
    'thr-csv-export': {
      threadId: 'thr-csv-export',
      diff: [
        {
          path: 'src/export.ts',
          oldPath: null,
          status: 'modified',
          additions: 18,
          deletions: 9,
          isBinary: false,
          hunks: [
            hunk(1, 1, [
              ['context', "import { Row } from './types.ts';"],
              ['del', ''],
              ['del', 'export function toCsv(rows: any[]): string {'],
              ['add', 'export interface CsvOptions {'],
              ['add', '  delimiter?: string;'],
              ['add', '}'],
              ['add', ''],
              ['add', 'export function toCsv(rows: Row[], options: CsvOptions = {}): string {'],
              ['context', "  if (rows.length === 0) return '';"],
              ['del', '  const keys = Object.keys(rows[0]);'],
              ['add', '  const keys = Object.keys(rows[0]) as (keyof Row)[];'],
              ['add', "  const delimiter = options.delimiter ?? ',';"],
              ['context', '  const escape = (value: unknown) => {'],
              ['del', '    return String(value).replace(/"/g, \'""\');'],
              ['add', "    const text = String(value ?? '');"],
              ['add', '    return /[",\\n]/.test(text) ? `"${text.replace(/"/g, \'""\')}"` : text;'],
              ['context', '  };'],
              ['del', "  return [keys.join(','), ...rows.map((row) => keys.map((k) => escape(row[k])).join(','))].join('\\n');"],
              ['add', '  const line = (cells: string[]) => cells.join(delimiter);'],
              ['add', "  return [line(keys), ...rows.map((row) => line(keys.map((k) => escape(row[k]))))].join('\\n');"],
              ['context', '}'],
            ]),
          ],
        },
        {
          path: 'src/export.test.ts',
          oldPath: null,
          status: 'added',
          additions: 27,
          deletions: 0,
          isBinary: false,
          hunks: [
            hunk(0, 1, [
              ['add', "import { test } from 'node:test';"],
              ['add', "import assert from 'node:assert/strict';"],
              ['add', "import { toCsv } from './export.ts';"],
              ['add', ''],
              ['add', "test('空行集返回空字符串', () => {"],
              ['add', "  assert.equal(toCsv([]), '');"],
              ['add', '});'],
              ['add', ''],
              ['add', "test('包含逗号与引号的值会被转义', () => {"],
              ['add', "  assert.equal(toCsv([{ name: 'a,\"b\"' }]), 'a,\"\"b\"\"\"');"],
              ['add', '});'],
            ]),
          ],
        },
      ],
      additions: 45,
      deletions: 9,
      evidence: {
        status: 'passed',
        checks: [
          { name: '类型检查', command: 'npm run typecheck', status: 'passed', durationMs: 8_400, summary: '0 个错误' },
          { name: '单元测试', command: 'npm test', status: 'passed', durationMs: 32_600, summary: '128 通过，0 失败' },
        ],
        boundCheckpointId: 'cp-t3-2',
        generatedAt: at(129),
        expiredAt: null,
      },
      agentNotes: '把 toCsv 的入参从 any[] 改成 Row[]，新增 CsvOptions 支持自定义分隔符；空值不再输出字符串 "undefined"；补了两个单元测试。',
      riskFlags: [],
      annotations: [],
      pr: null,
    },
    'thr-deps': {
      threadId: 'thr-deps',
      diff: [
        {
          path: 'package.json',
          oldPath: null,
          status: 'modified',
          additions: 3,
          deletions: 3,
          isBinary: false,
          hunks: [
            hunk(18, 18, [
              ['del', '    "@types/node": "^24.0.0",'],
              ['add', '    "@types/node": "^24.10.1",'],
              ['del', '    "typescript": "^7.0.2"'],
              ['add', '    "typescript": "^7.0.6"'],
              ['context', '  }'],
              ['context', '}'],
            ]),
          ],
        },
        {
          path: 'src/config.ts',
          oldPath: null,
          status: 'modified',
          additions: 2,
          deletions: 2,
          isBinary: false,
          hunks: [
            hunk(30, 30, [
              ['context', 'export const config = {'],
              ['del', '  port: process.env.PORT,'],
              ['add', '  port: Number(process.env.PORT ?? 3000),'],
              ['context', '} as const;'],
            ]),
          ],
        },
      ],
      additions: 5,
      deletions: 5,
      evidence: {
        status: 'failed',
        checks: [
          { name: '类型检查', command: 'npm run typecheck', status: 'failed', durationMs: 9_100, summary: '3 个类型错误：config.ts:31、jobs/retry.ts:12、jobs/retry.ts:44' },
          { name: '单元测试', command: 'npm test', status: 'skipped', durationMs: 0, summary: '类型检查失败，未运行' },
        ],
        boundCheckpointId: 'cp-t4-1',
        generatedAt: at(79),
        expiredAt: null,
      },
      agentNotes: '升级了 @types/node 与 typescript，并把端口号显式转成数字。还有 3 个类型错误没修完，需要再看 jobs/retry.ts。',
      riskFlags: [{ kind: 'lockfile', message: '改动包含 package.json，请确认锁文件一并提交。' }],
      annotations: [],
      pr: null,
    },
  };
}
