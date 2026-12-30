/**
 * 解析需求文档，取出需求条目。
 *
 * 功能需求写成表格行：`| FR-模块-序号 | 优先级 | 需求正文 |`
 * 设计原则写成：`| DP-序号 | 名称 | 说明 |`，它们都不可违背，按 P0 对待。
 * 其他带编号的表（工作包 WP、扩展点 X、目标 G、用户故事 US 等）不是需求条目，忽略。
 *
 * 文档会被别的对话追加章节，所以解析要稳健：认不出的行报告出来，不悄悄吞掉。
 */
const FR_ID = /^FR-[A-Z][A-Z0-9]*-\d+$/;
const DP_ID = /^DP-\d+$/;
const PRIORITY = /^P[0-3]$/;
const HEADING = /^#{2,4}\s+(.*)$/;
/** 表格单元格里转义的竖线。 */
const ESCAPED_PIPE = '\\|';
const PLACEHOLDER = '\u0000';

/** 把一行表格拆成单元格；不是表格行就返回 null。 */
export function splitRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const inner = trimmed.slice(1).replace(/\|\s*$/, '');
  return inner
    .replaceAll(ESCAPED_PIPE, PLACEHOLDER)
    .split('|')
    .map((cell) => cell.replaceAll(PLACEHOLDER, ESCAPED_PIPE).trim());
}

/** 章节标题里去掉括号里的模块代号：`6.1 安装与首启（FR-INS）` → `6.1 安装与首启`。 */
export function moduleLabel(heading) {
  return heading.replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim();
}

export function parseRequirements(markdown) {
  const requirements = [];
  const skipped = [];
  const duplicates = [];
  const seen = new Set();
  let section = '';
  // 模块代号到章节名的映射：`6.3 智能体接入（FR-PRV）` → FR-PRV。
  // 有的模块表格前面还有小节标题，所以模块名要从带代号的那个标题里取。
  const modules = {};

  const add = (item) => {
    if (seen.has(item.id)) {
      duplicates.push({ id: item.id, line: item.line });
      return;
    }
    seen.add(item.id);
    requirements.push(item);
  };

  String(markdown).split('\n').forEach((line, index) => {
    const heading = HEADING.exec(line);
    if (heading) {
      section = moduleLabel(heading[1]);
      const code = /(?:（|\()([^）)]+)(?:）|\))/.exec(heading[1]);
      if (code && /^FR-[A-Z][A-Z0-9]*$/.test(code[1].trim())) modules[code[1].trim()] = section;
      return;
    }
    const cells = splitRow(line);
    if (!cells || cells.length < 2) return;
    const [id, second, ...rest] = cells;

    if (DP_ID.test(id)) {
      add({
        id,
        priority: 'P0',
        kind: 'principle',
        text: [second, ...rest].filter(Boolean).join('：'),
        section,
        line: index + 1,
      });
      return;
    }
    if (!FR_ID.test(id)) return;

    if (!PRIORITY.test(second ?? '')) {
      skipped.push({ line: index + 1, id, text: line.trim(), reason: '缺少有效的优先级（应为 P0 到 P3）' });
      return;
    }
    const text = rest.join(' | ').trim();
    if (!text) {
      skipped.push({ line: index + 1, id, text: line.trim(), reason: '缺少需求正文' });
      return;
    }
    add({ id, priority: second, kind: 'requirement', text, section, line: index + 1 });
  });

  return { requirements, skipped, duplicates, modules };
}
