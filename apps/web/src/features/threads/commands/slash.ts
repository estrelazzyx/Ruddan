// 命令仅映射到当前输入框提供的动作。模板始终只生成可编辑的草稿。
const modes = [
  ['goal', '目标模式', 'Goal mode', '目标 任务目标 objective'],
  ['plan', '计划模式', 'Plan mode', '计划 规划 planning'],
  ['chat', '普通对话', 'Chat mode', '对话 聊天 普通 normal'],
] as const;

const actions = [
  ...modes,
  ['model', '选择模型', 'Choose model', '模型 智能体 切换模型 agent switch'],
  ['new', '新建对话', 'New chat', '新建 新对话 创建 thread'],
  ['attach', '添加附件', 'Attach files', '附件 文件 图片 上传 file image upload'],
  ['mention', '引用对话', 'Mention chat', '引用 提及 上下文 context reference'],
  ['side', '另开侧边聊天', 'New side chat', '侧边 侧边聊天 旁聊 btw aside'],
  ['delegate', '派给子对话', 'Delegate to a child chat', '委派 任务委派 协作 子对话 子任务 子智能体 task delegation'],
  ['race', '多方案竞速', 'Compare solutions', '竞速 多方案 方案对比 比较方案 compare'],
  ['board', '对话看板', 'Chat board', '看板 任务板 分栏 kanban'],
  ['changes', '查看变更', 'View changes', '变更 差异 修改 diff'],
  ['review', '代码审查', 'Code review', '审查 评审 审核'],
  ['browser', '打开浏览器', 'Open browser', '浏览器 网页 web preview'],
  ['files', '浏览项目文件', 'Browse project files', '项目文件 浏览文件 explorer'],
  ['pr', '拉取请求', 'Pull request', '拉取请求 合并请求 pullrequest mr'],
  ['terminal', '打开终端', 'Open terminal', '终端 命令行 shell'],
  ['history', '历史记录', 'History', '历史 记录 回滚 恢复 checkpoint'],
  ['find', '查找当前对话', 'Find in this chat', '查找 查消息 搜索正文'],
  ['search', '快找', 'Quick find', '搜索 全局搜索 palette'],
  ['settings', '设置', 'Settings', '设置 偏好 配置 preferences config'],
  ['help', '帮助', 'Help', '帮助 指令 命令 快捷键 commands shortcuts'],
] as const;

const templates = [
  ['explain', '解释代码', 'Explain code', '解释 讲解 说明',
    '请解释下面的代码如何工作，说明输入、输出和边界条件。', 'Explain how this code works, including inputs, outputs and edge cases.'],
  ['test', '补充测试', 'Add tests', '测试 用例 单测 tests',
    '请为以下功能补充测试，覆盖正常流程、边界条件和失败情况。', 'Add tests for the following behavior, including edge cases and failures.'],
  ['fix', '修复问题', 'Fix a bug', '修复 问题 排错 调试 debug bug',
    '请先复现以下问题，找出原因，做最小修复并补充回归测试。', 'Reproduce this problem, identify its cause, make a minimal fix and add a regression test.'],
  ['summarize', '总结进展', 'Summarize', '总结 摘要 进度 进展 summary recap',
    '请总结当前进展、已验证的结果、未解决的问题和下一步。', 'Summarize progress, verified results, open issues and next steps.'],
  ['refactor', '重构代码', 'Refactor', '重构 整理 简化 simplify',
    '请在保持现有行为的前提下简化以下代码，说明改动并验证。', 'Simplify this code while preserving its behavior. Explain and verify the changes.'],
  ['docs', '补充文档', 'Write docs', '文档 示例 说明书 documentation',
    '请为以下功能写一份简明的使用说明，包含示例和常见问题。', 'Write a concise guide to this feature with examples and common questions.'],
] as const;

export type SlashAction = typeof actions[number][0];
export type SlashActions = Partial<Record<SlashAction, () => void>>;
type Entry = typeof actions[number] | typeof templates[number];
const namesOf = (item: Entry) => [item[0], item[1], ...item[3].split(' ')];
const modeNames = new Set(modes.flatMap(namesOf));
const localNames = new Set(actions.filter(row => row[0] === 'find' || row[0] === 'search').flatMap(namesOf));
export function pendingFindCommand(text: string) {
  const word = text[0] === '/' && prefix.exec(text)?.[1];
  return !!word && localNames.has(word.toLowerCase());
}
const raceNames = new Set(actions.filter(row => row[0] === 'race').flatMap(namesOf));
export function pendingRaceCommand(text: string) {
  const word = text[0] === '/' && prefix.exec(text)?.[1];
  return !!word && raceNames.has(word.toLowerCase());
}
const delegateNames = new Set(actions.filter(row => row[0] === 'delegate').flatMap(namesOf));
export function pendingDelegateCommand(text: string) {
  const word = text[0] === '/' && prefix.exec(text)?.[1];
  return !!word && delegateNames.has(word.toLowerCase());
}
const sideNames = new Set(actions.filter(row => row[0] === 'side').flatMap(namesOf));
export function pendingSideCommand(text: string) {
  const word = text[0] === '/' && prefix.exec(text)?.[1];
  return !!word && sideNames.has(word.toLowerCase());
}
const entries = [...actions, ...templates].map(item => ({ item, names: namesOf(item) }));

// 只识别段首的一条命令。路径、URL、带标点的词和未知命令继续作为普通正文。
const prefix = /^\/([a-zA-Z\u3400-\u9fff]{0,32})(?:\r\n|\s|$)/;

// 即使菜单已关闭或当前模型不支持该模式，发送时仍能识别所有完整的模式别名。
export function pendingModeCommand(text: string) {
  if (text[0] !== '/') return false;
  const word = prefix.exec(text)?.[1];
  return !!word && modeNames.has(word.toLowerCase());
}

export function slashOptions(text: string, available: SlashActions, en: boolean) {
  if (text[0] !== '/') return [];
  const parts = prefix.exec(text);
  if (!parts) return [];
  const query = parts[1]!.toLowerCase();
  const arg = parts[0].length === query.length + 1 ? undefined : text.slice(parts[0].length);
  if (!query && arg !== undefined) return [];
  const rows = [];
  for (const { item, names } of entries) {
    const [key, zh, english] = item;
    const exact = names.includes(query);
    if (!exact && (arg !== undefined || !names.some(name => name.startsWith(query)))) continue;
    const action = item.length === 4 ? available[item[0]] : undefined;
    if (item.length === 4 && !action) continue;
    const prompt = item.length === 6 ? item[en ? 5 : 4] : '';
    rows.push({ key, title: en ? english : zh, action, exact, template: !!prompt,
      value: prompt ? prompt + '\n' + (arg ?? '') : arg ?? '' });
  }
  return rows.sort((a, b) => Number(b.exact) - Number(a.exact));
}

export type SlashOption = ReturnType<typeof slashOptions>[number];

export function slashKey(key: string, size: number, index: number) {
  if (!size) return null;
  switch (key) {
    case 'ArrowDown': return (index + 1) % size;
    case 'ArrowUp': return (index + size - 1) % size;
    case 'Escape': return 'close';
    case 'Tab': case 'Enter': return 'choose';
    default: return null;
  }
}

// 有空间时优先显示在输入框上方。浮层刚好贴近屏幕顶端时改用下方。
export function slashPosition(
  field: Pick<DOMRect, 'left' | 'top' | 'bottom' | 'width'>,
  view: { offsetLeft: number; offsetTop: number; width: number; height: number },
) {
  const margin = 8;
  const width = Math.min(Math.max(field.width, 328), 440, view.width - margin * 2);
  const left = Math.max(view.offsetLeft + margin, Math.min(field.left, view.offsetLeft + view.width - width - margin));
  const above = field.top - view.offsetTop - margin * 2;
  const below = view.offsetTop + view.height - field.bottom - margin * 2;
  const up = above >= 156 || above >= below;
  const height = Math.min(356, view.height - margin * 2, Math.max(54, up ? above : below));
  const y = up ? field.top - margin - height : field.bottom + margin;
  const start = Math.max(view.offsetTop + margin, Math.min(y, view.offsetTop + view.height - height - margin));
  return { left, width, top: up ? start + height : start, height, up };
}
