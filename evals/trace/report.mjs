#!/usr/bin/env node
/**
 * 需求覆盖报告：哪些需求已经有测试提到、哪些只有代码提到、哪些完全没人碰。
 *
 *   node marina/evals/trace/report.mjs              # 报告，P0 的缺口排最前面
 *   node marina/evals/trace/report.mjs --brief      # 只看统计表
 *   node marina/evals/trace/report.mjs --only P0    # 只看某一档优先级
 *   node marina/evals/trace/report.mjs --json       # 机器可读
 *   node marina/evals/trace/report.mjs --doc <需求文档> --root <代码根目录>
 *
 * 只读。判定依据是需求编号有没有出现在测试文件或源码里，所以它回答的是“有人提到过吗”，
 * 不是“做对了吗”——那要靠评审（见 evals/conformance）。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATUS, classify, countBy, scanTree } from './extract.mjs';
import { parseRequirements } from './parse.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '..', '..');
const DEFAULT_DOC = resolve(DEFAULT_ROOT, '..', '02-需求文档.md');
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const STATUSES = ['tested', 'referenced', 'none'];

function build(doc, root, only) {
  const parsed = parseRequirements(readFileSync(doc, 'utf8'));
  const { rows, unknown } = classify(parsed, scanTree(root));
  return { doc, root, parsed, rows: only ? rows.filter((row) => row.priority === only) : rows, all: rows, unknown };
}

export function summarize(result) {
  const byPriority = countBy(result.rows, 'priority');
  const byStatus = Object.fromEntries(STATUSES.map((status) => [status, result.rows.filter((row) => row.status === status).length]));
  // 按模块统计：模块取编号的中间一段（FR-INS-01 → FR-INS）。
  const modules = new Map();
  for (const row of result.rows) {
    const key = row.kind === 'principle' ? 'DP' : row.id.split('-').slice(0, 2).join('-');
    // 模块名优先用文档里带代号的那个标题，取不到再用这一行所在的小节。
    const title = result.parsed.modules?.[key] ?? row.section;
    if (!modules.has(key)) modules.set(key, { key, title, total: 0, tested: 0, referenced: 0, none: 0, p0: 0, p0none: 0 });
    const module = modules.get(key);
    module.total += 1;
    module[row.status] += 1;
    if (row.priority === 'P0') {
      module.p0 += 1;
      if (row.status !== 'tested') module.p0none += 1;
    }
  }
  return { total: result.rows.length, byPriority, byStatus, modules: [...modules.values()] };
}

function pad(text, width) {
  const visual = String(text).replace(/[^\x00-\x7f]/g, 'xx').length;
  return String(text) + ' '.repeat(Math.max(0, width - visual));
}

export function formatReport(result, brief = false) {
  const { total, byPriority, byStatus, modules } = summarize(result);
  const out = [
    `Ruddan 需求覆盖报告`,
    `需求文档 ${result.doc}`,
    `代码根目录 ${result.root}`,
    '',
    `需求 ${total} 条：${PRIORITIES.filter((p) => byPriority[p]).map((p) => `${p} ${byPriority[p]}`).join(' · ')}`,
    `测试提到 ${byStatus.tested} · 仅代码提到 ${byStatus.referenced} · 没人提到 ${byStatus.none}`,
    '',
    '各模块（P0 缺口 = 测试还没有提到的 P0 条数）',
    `  ${pad('模块', 30)}${pad('章节', 22)}${pad('总数', 6)}${pad('测试', 6)}${pad('代码', 6)}${pad('没有', 6)}${pad('P0', 5)}P0缺口`,
  ];
  const ordered = modules.sort((a, b) => b.p0none - a.p0none || a.key.localeCompare(b.key));
  for (const module of ordered) {
    out.push(
      `  ${pad(module.key, 30)}${pad(module.title.slice(0, 20), 22)}${pad(module.total, 6)}${pad(module.tested, 6)}${pad(module.referenced, 6)}${pad(module.none, 6)}${pad(module.p0, 5)}${module.p0none}`,
    );
  }
  if (!brief) {
    const gaps = result.rows.filter((row) => row.status !== 'tested' && (row.priority === 'P0'));
    out.push('', `测试还没有提到的 P0（${gaps.length} 条；“没有”在前）`);
    for (const status of ['none', 'referenced']) {
      for (const row of gaps.filter((item) => item.status === status)) {
        out.push(`  ${pad(row.id, 14)}${pad(STATUS[status], 8)}${row.text.slice(0, 70)}`);
      }
    }
  }
  if (result.parsed.skipped.length > 0) {
    out.push('', `需求文档里认不出的行（${result.parsed.skipped.length}）`);
    for (const item of result.parsed.skipped.slice(0, 20)) out.push(`  第 ${item.line} 行：${item.reason}  ${item.text.slice(0, 60)}`);
  }
  if (result.parsed.duplicates.length > 0) {
    out.push('', `重复出现、只算第一次的编号（${result.parsed.duplicates.length}）：${result.parsed.duplicates.map((d) => `${d.id}@${d.line}`).slice(0, 10).join('、')}`);
  }
  if (result.unknown.length > 0) {
    out.push('', `代码里引用了、但需求文档里没有的编号（${result.unknown.length}，可能是写错了或已废弃）`);
    for (const item of result.unknown.slice(0, 20)) out.push(`  ${pad(item.id, 14)}${item.files.slice(0, 2).join('、')}`);
  }
  return out.join('\n');
}

function main(argv) {
  const doc = argv.includes('--doc') ? resolve(argv[argv.indexOf('--doc') + 1] ?? DEFAULT_DOC) : DEFAULT_DOC;
  const root = argv.includes('--root') ? resolve(argv[argv.indexOf('--root') + 1] ?? DEFAULT_ROOT) : DEFAULT_ROOT;
  const only = argv.includes('--only') ? (argv[argv.indexOf('--only') + 1] ?? '') : '';
  const result = build(doc, root, only);
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ ...result, summary: summarize(result) }, null, 2));
  } else {
    console.log(formatReport(result, argv.includes('--brief')));
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
