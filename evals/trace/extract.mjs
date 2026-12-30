/**
 * 扫描实现与测试里出现的需求编号，判断每条需求被“提到”到了什么程度。
 *
 * 约定：实现某条需求时，在测试标题或代码注释里写上它的编号（FR-INS-01、DP-3 等）。
 * 这里只做被动的文本扫描，不改任何文件。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const ID_PATTERN = /\b(?:FR-[A-Z][A-Z0-9]*-\d{2}(?:、\d{2}\b)+|FR-[A-Z][A-Z0-9]*-\d+|DP-\d+)\b/g;
const SCANNED = /\.(ts|tsx|js|mjs|cjs|swift|sh|rs|go)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.data', 'coverage']);

/** 三种状态。措辞要诚实：测试文件里提到了编号，不等于这条需求被测透了。 */
export const STATUS = {
  tested: '测试提到',
  referenced: '仅代码提到',
  none: '没人提到',
};

export function extractIds(text) {
  const ids = new Set();
  for (const match of String(text).match(ID_PATTERN) ?? []) {
    const [first, ...rest] = match.split('、');
    ids.add(first);
    // 只识别紧随两位功能编号的两位简写，不猜测省略号、区间或说明中的普通数字。
    for (const suffix of rest) ids.add(first.slice(0, -2) + suffix);
  }
  return ids;
}

export function isTestFile(file, source = '') {
  return /\.test\.[a-z]+$/.test(file) || /(^|\/)(test|tests)\//.test(file) ||
    (/^(evals|install\/packaging)\//.test(file) && /^import\s+[^'"\n]+\s+from\s+['"]node:test['"]/m.test(source));
}

export function listSourceFiles(root, current = root, found = []) {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      // 不扫追踪工具自己：它的测试里有成段的样例编号。
      if (full === join(root, 'evals', 'trace')) continue;
      listSourceFiles(root, full, found);
    } else if (SCANNED.test(entry.name)) {
      found.push(relative(root, full).split('\\').join('/'));
    }
  }
  return found.sort();
}

/** 扫描整棵源码树。返回每个编号出现在哪些测试文件、哪些非测试文件里。 */
export function scanTree(root) {
  const tested = new Map();
  const referenced = new Map();
  const add = (map, id, file) => {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(file);
  };
  let files = 0;
  for (const file of listSourceFiles(root)) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    files += 1;
    const target = isTestFile(file, text) ? tested : referenced;
    for (const id of extractIds(text)) add(target, id, file);
  }
  return { tested, referenced, files };
}

/** 把扫描结果套到需求清单上。 */
export function classify(parsed, scan) {
  const rows = parsed.requirements.map((requirement) => {
    const tests = scan.tested.get(requirement.id) ?? [];
    const sources = scan.referenced.get(requirement.id) ?? [];
    const status = tests.length > 0 ? 'tested' : sources.length > 0 ? 'referenced' : 'none';
    return { ...requirement, status, tests, sources };
  });
  const known = new Set(parsed.requirements.map((requirement) => requirement.id));
  const unknown = new Map();
  for (const map of [scan.tested, scan.referenced]) {
    for (const [id, files] of map) {
      if (known.has(id)) continue;
      if (!unknown.has(id)) unknown.set(id, []);
      unknown.get(id).push(...files);
    }
  }
  return { rows, unknown: [...unknown.entries()].map(([id, files]) => ({ id, files })).sort((a, b) => a.id.localeCompare(b.id)) };
}

export function countBy(rows, key) {
  const counts = {};
  for (const row of rows) counts[row[key]] = (counts[row[key]] ?? 0) + 1;
  return counts;
}
