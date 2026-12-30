// 需求 §8.5。现有超限分文件、分规则记账，减少后不能用来抵扣别处的增长。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ignored = new Set(['.git', '.data', '.cache', '.build', 'build', 'dist', 'node_modules', 'coverage', 'target']);
const source = /\.(?:[mc]?[jt]sx?|swift|rs|go|css|sh|py)$/;
const patterns = {
  'eslint-disable': /^\s*(?:\/\/|\/\*|\*)\s*eslint-disable\b/,
  'type-suppression': /^\s*(?:\/\/|\/\*|\*)\s*@ts-(?:ignore|nocheck)\b/,
  'unsafe-html': /\bdangerouslySetInnerHTML\s*=|\.(?:innerHTML|outerHTML)\s*\+?=(?!=)|\.insertAdjacentHTML\s*\(/,
};
const cap = { lines: 800, patches: 5 };

function* files(root, path = '') {
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
    const file = path ? path + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (!ignored.has(entry.name)) yield* files(root, file);
    } else if (entry.isFile()) yield file;
  }
}

export function audit(root, baseline = {}) {
  const debt = {}, issues = [], patches = [];
  let scanned = 0;
  function record(file, rule, value, line) {
    const target = cap[rule] ?? 0;
    if (value <= target) return;
    const limit = baseline[file]?.[rule] ?? target;
    (debt[file] ??= {})[rule] = value;
    if (value > limit) issues.push({ file, rule, line, value, limit });
  }
  for (const file of files(root)) {
    if (/(^|\/)(?:patches|\.yarn\/patches)\/.+\.(?:patch|diff)$/.test(file)) patches.push(file);
    if (!source.test(file)) continue;
    scanned++;
    const lines = readFileSync(join(root, file), 'utf8').split(/\r\n|\n|\r/);
    if (lines.at(-1) === '') lines.pop();
    record(file, 'lines', lines.length, (baseline[file]?.lines ?? cap.lines) + 1);
    if (!/\.[mc]?[jt]sx?$/.test(file)) continue;
    for (const [rule, regex] of Object.entries(patterns)) {
      const hits = [];
      lines.forEach((line, i) => { if (regex.test(line)) hits.push(i + 1); });
      record(file, rule, hits.length, hits[baseline[file]?.[rule] ?? 0]);
    }
  }
  patches.sort();
  if (patches.length > cap.patches) {
    issues.push({ file: patches[cap.patches], rule: 'patches', line: 1, value: patches.length, limit: cap.patches });
  }
  // 过时的豁免也要移除。否则先减少再增加会悄悄用掉旧额度。
  for (const [file, limits] of Object.entries(baseline)) {
    for (const [rule, limit] of Object.entries(limits)) {
      const value = debt[file]?.[rule] ?? 0;
      if (value < limit) issues.push({ file, rule, line: 1, value, limit, stale: true });
    }
  }
  return { scanned, patches, debt, issues, pass: issues.length === 0 };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { json: { type: 'boolean' }, strict: { type: 'boolean' } } });
  const root = fileURLToPath(new URL('../', import.meta.url));
  const baseline = values.strict ? {} : JSON.parse(readFileSync(new URL('baseline.json', import.meta.url), 'utf8'));
  const result = audit(root, baseline);
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('检查 ' + result.scanned + ' 个源码文件，依赖补丁 ' + result.patches.length + ' 个');
    for (const [file, outstanding] of Object.entries(result.debt)) {
      console.log('待清理  ' + file + '  ' + JSON.stringify(outstanding));
    }
    for (const { file, line, rule, value, limit, stale } of result.issues) {
      console.error([file + ':' + line, rule, value, stale ? '已减少，请收紧基线' : '超过上限', limit].join(' '));
    }
    console.log(result.pass ? '检查通过' : '检查未通过');
  }
  if (!result.pass) process.exitCode = 1;
}
