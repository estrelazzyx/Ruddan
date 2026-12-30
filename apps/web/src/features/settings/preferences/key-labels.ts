import type { KeyAction } from '../../../lib/keybindings.ts';

// Show and index the same action names. Aliases are independent of the user's current key bindings.
export const shortcutNames: Record<KeyAction, [zh: string, en: string, aliases: string]> = {
  settings: ['搜索设置', 'Find a setting', '设置快捷键 搜索设置 设置搜索 preferences'],
  sidebar: ['展开或收起侧栏', 'Toggle sidebar', '侧边栏快捷键 隐藏侧边 收起项目'],
  newChat: ['新建对话', 'New chat', '新对话快捷键 新建会话 new thread'],
  compose: ['聚焦输入框', 'Focus composer', '输入框快捷键 光标 消息框 focus input'],
  findMessages: ['查找当前对话', 'Find in this chat', '查找消息 聊天记录 搜索正文 find text messages'],
  model: ['切换模型', 'Choose model', '切换模型快捷键 模型切换 选择模型 switch model'],
  terminal: ['打开或收起终端', 'Toggle terminal', '打开终端快捷键 shell'],
  details: ['对话详情', 'Thread details', '详情快捷键 会话详情 查看详情'],
  board: ['打开看板', 'Open board', '看板快捷键 任务看板 kanban'],
  changes: ['查看当前变更', 'View changes', '变更快捷键 差异快捷键 diff'],
  alerts: ['通知记录', 'Notifications', '通知快捷键 消息记录 alerts'],
};
