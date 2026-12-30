/**
 * 回合结束时产出的示例变更包，让审查页有东西可看。纯逻辑，内容由提示词决定，同样的提示词得到同样的结果。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { ChangePackage, DiffHunk, DiffLine, RiskFlag } from '../../../lib/transport.ts';

type LineSpec = readonly [DiffLine['type'], string];

/** 稳定的短哈希（djb2），用来给示例文件起名。 */
function shortHash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

export function targetPathFor(prompt: string): string {
  return `src/work/runner-${shortHash(prompt)}.ts`;
}

function hunk(oldStart: number, newStart: number, spec: readonly LineSpec[]): DiffHunk {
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

/** 按提示词里的关键词给出风险标记（FR-REV-09 的五种里能从文字上看出来的四种）。 */
export function riskFlagsFor(prompt: string): RiskFlag[] {
  const flags: RiskFlag[] = [];
  if (/(依赖|package\.json|lock|升级|upgrade)/i.test(prompt)) {
    flags.push({ kind: 'lockfile', message: '改动可能涉及依赖清单，请确认锁文件一并提交。' });
  }
  if (/(迁移|migration)/i.test(prompt)) {
    flags.push({ kind: 'migration', message: '改动可能包含数据库迁移脚本。' });
  }
  if (/(\.env|secret|密钥|token|凭据|credential)/i.test(prompt)) {
    flags.push({ kind: 'sensitivePath', message: '改动可能涉及敏感路径，请确认没有写入密钥。' });
  }
  if (/(删除|清理|remove|delete)/i.test(prompt)) {
    flags.push({ kind: 'largeDeletion', message: '提示词里提到删除或清理，请确认删除的范围。' });
  }
  return flags;
}

export const SAMPLE_CHECKS = [
  { name: '类型检查', command: 'npm run typecheck', status: 'passed' as const, durationMs: 6_400, summary: '0 个错误' },
  { name: '单元测试', command: 'npm test', status: 'passed' as const, durationMs: 18_900, summary: '128 通过，0 失败' },
];

export function buildSampleChange(input: {
  threadId: string;
  turnId: string;
  checkpointId: string;
  now: number;
  prompt: string;
}): ChangePackage {
  const target = targetPathFor(input.prompt);
  const testFile = target.replace(/\.ts$/, '.test.ts');
  const module = target.split('/').at(-1)?.replace(/\.ts$/, '') ?? 'runner';

  const modifiedLines: LineSpec[] = [
    ['context', "import { readConfig } from '../config.ts';"],
    ['context', ''],
    ['del', 'export async function run(task: string): Promise<void> {'],
    ['del', '  const config = readConfig();'],
    ['del', '  await execute(task, config);'],
    ['add', 'export interface RunOptions {'],
    ['add', '  dryRun?: boolean;'],
    ['add', '}'],
    ['add', ''],
    ['add', 'export async function run(task: string, options: RunOptions = {}): Promise<void> {'],
    ['add', '  const config = readConfig();'],
    ['add', '  if (options.dryRun) {'],
    ['add', "    console.info(`[dry-run] ${task}`);"],
    ['add', '    return;'],
    ['add', '  }'],
    ['add', '  await execute(task, config);'],
    ['context', '}'],
  ];
  const addedLines: LineSpec[] = [
    ['add', "import { test } from 'node:test';"],
    ['add', "import assert from 'node:assert/strict';"],
    ['add', `import { run } from './${module}.ts';`],
    ['add', ''],
    ['add', "test('dry run 不执行任务', async () => {"],
    ['add', "  await run('demo', { dryRun: true });"],
    ['add', '  assert.ok(true);'],
    ['add', '});'],
  ];

  const count = (lines: LineSpec[], type: DiffLine['type']): number => lines.filter(([kind]) => kind === type).length;

  const excerpt = input.prompt.length > 40 ? `${input.prompt.slice(0, 40)}…` : input.prompt;
  return {
    threadId: input.threadId,
    diff: [
      {
        path: target,
        oldPath: null,
        status: 'modified',
        additions: count(modifiedLines, 'add'),
        deletions: count(modifiedLines, 'del'),
        isBinary: false,
        hunks: [hunk(1, 1, modifiedLines)],
      },
      {
        path: testFile,
        oldPath: null,
        status: 'added',
        additions: count(addedLines, 'add'),
        deletions: 0,
        isBinary: false,
        hunks: [hunk(0, 1, addedLines)],
      },
    ],
    additions: count(modifiedLines, 'add') + count(addedLines, 'add'),
    deletions: count(modifiedLines, 'del'),
    evidence: {
      status: 'passed',
      checks: SAMPLE_CHECKS,
      boundCheckpointId: input.checkpointId,
      generatedAt: input.now,
      expiredAt: null,
    },
    agentNotes: `按“${excerpt}”做了修改：给 run 加了 dryRun 选项，并补了一个测试。`,
    riskFlags: riskFlagsFor(input.prompt),
    annotations: [],
    pr: null,
  };
}
