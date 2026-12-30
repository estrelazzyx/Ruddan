// 在仓库根目录运行 node --test evals/trace/trace.test.mjs
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classify, extractIds, isTestFile, scanTree } from './extract.mjs';
import { parseRequirements, splitRow } from './parse.mjs';
import { formatReport, summarize } from './report.mjs';

const SAMPLE = `# Ruddan 需求文档

## 4. 设计原则

| 编号 | 原则 | 说明 |
| --- | --- | --- |
| DP-1 | 服务端独占 | 智能体进程只归服务端所有 |
| DP-2 | 一个契约 | 所有客户端走同一套契约 |

## 6. 功能需求

### 6.1 安装与首启（FR-INS）

| 编号 | 优先级 | 需求 |
| --- | --- | --- |
| FR-INS-01 | P0 | 提供一条命令的安装脚本 |
| FR-INS-02 | P0 | 安装后执行 marina 即启动 |
| FR-INS-03 | P1 | 首启向导 |
| FR-INS-04 | P9 | 优先级写错了 |
| FR-INS-05 | P0 | |
| FR-INS-01 | P0 | 重复出现的编号 |

### 6.2 环境与服务端（FR-ENV）

| 编号 | 优先级 | 需求 |
| --- | --- | --- |
| FR-ENV-01 | P0 | 服务端作为后台常驻服务运行 \\| 不被打断 |
| FR-ENV-02 | P0 | 每个环境有持久标识 |

### 6.3 智能体接入（FR-PRV）

#### 6.3.2 需求

| 编号 | 优先级 | 需求 |
| --- | --- | --- |
| FR-PRV-01 | P0 | 只读能力声明 |
| FR-PRV-02 | P1 | 版本探测 |

## 10. 工作分解

| 工作包 | 内容 |
| --- | --- |
| WP-1 | 契约与传输 |
| X-01 | 扩展点不是需求 |

## 14. 扩展方向（合并章节，后来追加的）

| 编号 | 优先级 | 需求 |
| --- | --- | --- |
| FR-NEW-01 | P2 | 新章节里的新需求 |
`;

const parsedModules = (text) => parseRequirements(text).modules;

test('拆表格行：处理首尾竖线与转义的竖线', () => {
  assert.deepEqual(splitRow('| a | b |'), ['a', 'b']);
  assert.deepEqual(splitRow('|a|b|'), ['a', 'b']);
  assert.deepEqual(splitRow('| FR-ENV-01 | P0 | 服务端运行 \\| 不被打断 |'), ['FR-ENV-01', 'P0', '服务端运行 \\| 不被打断']);
  assert.equal(splitRow('不是表格'), null);
});

test('解析：功能需求、设计原则、后追加的章节都认；其他编号的表不算需求', () => {
  const { requirements, skipped, duplicates } = parseRequirements(SAMPLE);
  const ids = requirements.map((item) => item.id);
  assert.deepEqual(ids, ['DP-1', 'DP-2', 'FR-INS-01', 'FR-INS-02', 'FR-INS-03', 'FR-ENV-01', 'FR-ENV-02', 'FR-PRV-01', 'FR-PRV-02', 'FR-NEW-01']);

  const first = requirements.find((item) => item.id === 'FR-INS-01');
  assert.equal(first.priority, 'P0');
  assert.equal(first.section, '6.1 安装与首启');
  assert.equal(first.text, '提供一条命令的安装脚本');

  // 表格前面有小节标题时，模块名取带代号的那个标题。
  assert.equal(parsedModules(SAMPLE)['FR-PRV'], '6.3 智能体接入');

  const principle = requirements.find((item) => item.id === 'DP-2');
  assert.equal(principle.priority, 'P0', '设计原则不可违背，按 P0 对待');
  assert.equal(principle.kind, 'principle');
  assert.match(principle.text, /一个契约：/);

  assert.equal(requirements.find((item) => item.id === 'FR-NEW-01').section, '14. 扩展方向');
  assert.equal(requirements.find((item) => item.id === 'FR-ENV-01').text, '服务端作为后台常驻服务运行 \\| 不被打断');
});

test('解析：认不出的行报告出来，不悄悄吞掉；重复的编号只算第一次', () => {
  const { skipped, duplicates } = parseRequirements(SAMPLE);
  assert.deepEqual(skipped.map((item) => [item.id, item.reason.slice(0, 4)]), [['FR-INS-04', '缺少有效'], ['FR-INS-05', '缺少需求']]);
  assert.equal(skipped[0].line, SAMPLE.split('\n').findIndex((line) => line.includes('FR-INS-04')) + 1);
  assert.deepEqual(duplicates, [{ id: 'FR-INS-01', line: SAMPLE.split('\n').findIndex((line) => line.includes('重复出现')) + 1 }]);
});

test('提取编号：只认确实像编号的，不把普通文本当成编号', () => {
  assert.deepEqual([...extractIds('// 实现 FR-INS-01 与 DP-3；参见 FR-RMT-20。')].sort(), ['DP-3', 'FR-INS-01', 'FR-RMT-20']);
  assert.deepEqual([...extractIds('XFR-INS-01 FR-INS-01a FR_INS_01 WP-1 X-01 G-3 US-2 02-需求文档.md')], []);
  assert.deepEqual([...extractIds('FR-INS-011')], ['FR-INS-011']);
  assert.deepEqual([...extractIds('FR-REV-05、06、07、FR-WS-08 与 FR-REV-06')],
    ['FR-REV-05', 'FR-REV-06', 'FR-REV-07', 'FR-WS-08']);
  assert.deepEqual([...extractIds('FR-WS-01、02a，DP-1、02，FR-PRV-005、09，FR-REV-02～09、12')],
    ['FR-WS-01', 'DP-1', 'FR-PRV-005', 'FR-REV-02']);
  assert.deepEqual([...extractIds('')], []);
});

test('带数字的模块名既能登记也能匹配，支持同组编号简写', () => {
  const parsed = parseRequirements([
    '### 6.17 国际化与可访问性（FR-I18N）',
    '| FR-I18N-01 | P0 | 支持中英文 |',
    '| FR-I18N-02 | P0 | 支持键盘 |',
    '| FR-I18N-03 | P1 | 差异配色 |',
    '| FR-I18N-04 | P1 | 社区翻译 |',
  ].join('\n'));
  assert.equal(parsed.modules['FR-I18N'], '6.17 国际化与可访问性');
  const ids = ['FR-I18N-01', 'FR-I18N-02', 'FR-I18N-03', 'FR-I18N-04'];
  assert.deepEqual(parsed.requirements.map(row => row.id), ids);
  assert.deepEqual([...extractIds('FR-I18N-01、02、03，FR-I18N-04')], ids);
  assert.deepEqual([...extractIds('FR-18-01 FR-i18n-01 FR-I18N-01a XFR-I18N-01')], []);
  const scan = { tested: new Map([[ids[1], ['test/a.ts']]]), referenced: new Map([[ids[0], ['app.ts']]]) };
  const { rows } = classify(parsed, scan);
  assert.deepEqual(rows.map(row => row.status), ['referenced', 'tested', 'none', 'none']);
});

test('命令行在独立检出中可按优先级统计数字模块，不把错误路径报成零覆盖', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'ruddan 需求 '));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'report.mjs'), ...args],
    { cwd: tmp, encoding: 'utf8' });
  writeFileSync(join(tmp, '需求.md'), [
    '## 语言 (FR-I18N)',
    '| FR-I18N-01 | P0 | 语言选择 |',
    '| FR-I18N-02 | P0 | 键盘操作 |',
    '| FR-I18N-03 | P1 | 颜色选择 |',
  ].join('\n'));
  writeFileSync(join(tmp, 'menu.test.ts'), '// FR-I18N-01、02');
  const ok = cli('--doc', '需求.md', '--root', '.', '--only', 'P0', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  const data = JSON.parse(ok.stdout);
  assert.deepEqual(data.rows.map(row => row.id), ['FR-I18N-01', 'FR-I18N-02']);
  assert.equal(data.summary.byStatus.tested, 2);
  assert.equal(data.summary.modules[0].title, '语言');
  assert.equal(data.all.length, 3);
  assert.deepEqual(data.unknown, []);
  for (const [key, value] of [['--root', 'missing'], ['--only', 'P9'], ['--doc', 'missing.md']]) {
    const args = key === '--doc' ? [] : ['--doc', '需求.md'];
    const bad = cli(...args, key, value, '--json');
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, '');
    assert.ok(bad.stderr.includes(key), bad.stderr);
  }
  const help = cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--doc/);
});

test('哪些文件算测试', () => {
  assert.equal(isTestFile('apps/server/src/providers/instances.test.ts'), true);
  assert.equal(isTestFile('marina/packages/backup/src/backup.test.ts'), true);
  assert.equal(isTestFile('apps/server/test/helpers.ts'), true);
  assert.equal(isTestFile('apps/server/src/main.ts'), false);
  assert.equal(isTestFile('apps/web/src/app.test.tsx'), true);
  assert.equal(isTestFile('packages/ui/src/latest.ts'), false);
  assert.equal(isTestFile('install/packaging/single/accept.mjs', "import { test } from 'node:test';"), true);
  assert.equal(isTestFile('evals/inspect.mjs', "// import { test } from 'node:test';"), false);
  assert.equal(isTestFile('evals/inspect.mjs', "import assert from 'node:assert/strict';"), false);
});

test('扫描与分类：测试提到 / 仅代码提到 / 没人提到；不认识的编号单列', () => {
  const root = mkdtempSync(join(tmpdir(), 'marina-trace-test-'));
  try {
    mkdirSync(join(root, 'apps', 'server', 'src'), { recursive: true });
    mkdirSync(join(root, 'apps', 'server', 'test'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
    mkdirSync(join(root, 'evals', 'trace'), { recursive: true });
    writeFileSync(join(root, 'apps', 'server', 'test', 'install.test.ts'), "test('FR-INS-01 一条命令安装', () => {});");
    writeFileSync(join(root, 'apps', 'server', 'src', 'main.ts'), '// FR-INS-02：启动后打开界面；也遵守 DP-1。');
    writeFileSync(join(root, 'apps', 'server', 'src', 'typo.ts'), '// FR-INS-99 写错了的编号');
    writeFileSync(join(root, 'node_modules', 'x', 'a.js'), '// FR-INS-03');
    writeFileSync(join(root, 'evals', 'trace', 'report.mjs'), "// FR-INS-03 不能把工具自己算进去");

    const scan = scanTree(root);
    const parsed = parseRequirements(SAMPLE);
    const { rows, unknown } = classify(parsed, scan);
    const statusOf = (id) => rows.find((row) => row.id === id).status;

    assert.equal(statusOf('FR-INS-01'), 'tested');
    assert.equal(statusOf('FR-INS-02'), 'referenced');
    assert.equal(statusOf('FR-INS-03'), 'none', '依赖目录和工具自己不算');
    assert.equal(statusOf('FR-ENV-01'), 'none');
    assert.equal(statusOf('DP-1'), 'referenced');
    assert.equal(statusOf('DP-2'), 'none');
    assert.deepEqual(unknown.map((item) => item.id), ['FR-INS-99']);

    const summary = summarize({ rows, all: rows, parsed });
    assert.equal(summary.total, 10);
    assert.deepEqual(summary.byStatus, { tested: 1, referenced: 2, none: 7 });
    // P0：两条设计原则、FR-INS-01、FR-INS-02、FR-ENV-01、FR-ENV-02、FR-PRV-01。
    assert.equal(summary.byPriority.P0, 7);
    assert.equal(summary.byPriority.P1, 2);
    assert.equal(summary.byPriority.P2, 1);
    const p0 = summarize({ rows: rows.filter(row => row.priority === 'P0'), all: rows, parsed });
    assert.equal(p0.total, 7);
    assert.deepEqual(p0.byPriority, { P0: 7 });
    assert.equal(summary.modules.find((module) => module.key === 'FR-PRV').title, '6.3 智能体接入');
    const ins = summary.modules.find((module) => module.key === 'FR-INS');
    assert.equal(ins.p0, 2);
    assert.equal(ins.p0none, 1, 'FR-INS-02 是 P0 但测试还没提到');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('报告：P0 缺口排在最前面，并如实写出认不出的行与不认识的编号', () => {
  const root = mkdtempSync(join(tmpdir(), 'marina-trace-test-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.test.ts'), "// FR-INS-01");
    const parsed = parseRequirements(SAMPLE);
    const { rows, unknown } = classify(parsed, scanTree(root));
    const report = formatReport({ doc: 'doc.md', root, parsed, rows, all: rows, unknown });
    assert.match(report, /需求 10 条：P0 7 · P1 2 · P2 1/);
    assert.match(report, /测试提到 1 · 仅代码提到 0 · 没人提到 9/);
    assert.match(report, /测试还没有提到的 P0（6 条/);
    assert.ok(report.indexOf('FR-INS-02') < report.indexOf('FR-ENV-01'), '同一状态里按文档顺序');
    assert.match(report, /认不出的行（2）/);
    assert.match(report, /重复出现、只算第一次的编号（1）/);
    // 简报只有统计表，不列明细。
    assert.doesNotMatch(formatReport({ doc: 'd', root, parsed, rows, all: rows, unknown }, true), /测试还没有提到的 P0（\d+ 条/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
