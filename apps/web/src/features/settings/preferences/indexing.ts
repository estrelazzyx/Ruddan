import { shortcutNames } from './key-labels.ts';

// 对照可见目录生成索引。禁止把主机路径、配置值或账号名称加入搜索。
export type SectionItem = [key: string, title: string, count?: number];
export type MaybeSection = SectionItem | false | null | undefined;
type Keyword = [panel: string, setting: string, zh: string, en: string, aliases: string];
const rows: Keyword[] = [
  ['device', 'language', '界面语言', 'Language', '中文 英语 英文 English 简体'],
  ['device', 'pageAlerts', '后台提醒', 'Page notifications', '静音 系统通知 消息 横幅 提醒'],
  ['device', 'quiet', '免打扰时间', 'Quiet hours', '勿扰 打扰 mute silent 消息 静音'],
  ['device', 'palette', '命令面板快捷键', 'Command palette shortcut', 'ctrl k ⌘k 搜索 全局'],
  ['device', 'offline', '离线阅读会话', 'Offline reading', '离线缓存 本地存储 offline cache'],
  ['appearance', 'theme', '主题与深浅色', 'Theme', '外观 深色模式 暗色 夜间 浅色 亮色 黑暗 dark light system'],
  ['appearance', 'colorBlind', '色弱友好配色', 'Accessible colors', '对比颜色 色盲 contrast'],
  ['appearance', 'chatFace', '消息字体', 'Message font', '字体 聊天字体 对话字体 等宽 衬线'],
  ['appearance', 'chatFontSize', '消息字号', 'Message font size', '字体大小 聊天字号 文字大小 文本字号 缩放'],
  ['appearance', 'chatLineHeight', '消息行高', 'Message line height', '行间距 间距'],
  ['appearance', 'chatWidth', '对话宽度', 'Chat width', '消息宽度 聊天宽度 紧凑 全宽 铺满'],
  ['appearance', 'chatTimes', '显示消息时间', 'Message timestamps', '时间戳 发送时间'],
  ['appearance', 'groupTools', '合并已完成的工具调用', 'Group tool calls', '折叠 工具输出 tools'],
  ['appearance', 'codeFontSize', '代码字号', 'Code font size', '代码字体 脚本字体'],
  ['appearance', 'codeWrap', '代码块自动换行', 'Wrap code blocks', '长行 横向滚动'],
  ['providers', 'agent-claude', 'Claude Code 设置', 'Claude Code settings', 'Anthropic 克劳德 智能体程序 程序路径 账号 登录 安装 路径 Claude 程序'],
  ['providers', 'model-claude', 'Claude 模型与推理强度', 'Claude models & effort', 'Anthropic Claude 强度 Claude 模型强度 Claude 推理强度 Claude effort Opus 5.5 Claude Opus 5.5 claude-opus-5-5 Sonnet Haiku 克劳德 思考强度 模型强度 reasoning effort max'],
  ['providers', 'agent-codex', 'Codex 设置', 'Codex settings', 'OpenAI 智能体程序 程序路径 账号 登录 安装 路径 Codex 程序'],
  ['providers', 'model-codex', 'Codex 模型与推理强度', 'Codex models & effort', 'OpenAI Codex 强度 Codex 模型强度 Codex effort GPT 模型强度 思考强度 推理档位 reasoning effort xhigh'],
  ['providers', 'agent-opencode', 'OpenCode 设置', 'OpenCode settings', 'opencode 智能体程序 模型 账号 登录 安装 程序路径'],
  ['chat', 'defaultModel', '默认模型与推理强度', 'Default model & reasoning effort',
    '模型强度 思考强度 推理档位 模型选择 选择模型 切换模型 默认智能体 厂商 新建对话默认模型'],
  ['chat', 'defaultWork', '默认工作方式', 'Starting mode', '计划模式 目标模式 对话模式 工作模式 plan goal chat'],
  ['chat', 'sendKey', '回车发送与换行', 'Send shortcut', '回车键 Enter ctrl enter shift return 发送消息 发送快捷键'],
  ['chat', 'childOpen', '子对话打开方式', 'Open child chats', '主对话 并排 单独打开 分屏 独立页面 父子 委派 parent split pane separate page delegated'],
  ['chat', 'followUp', '运行中追加消息', 'Follow-up messages', '排队 引导 queue steer'],
  ['diff', 'diffLayout', '默认对比方式', 'Diff layout', '分栏 左右对比 并排 行内比对 side by side split unified'],
  ['diff', 'diffWrap', '差异长行自动换行', 'Wrap diff lines', '折行'],
  ['diff', 'diffMarkers', '显示增删符号', 'Diff markers', '加减号'],
  ['diff', 'diffTabSize', '制表符宽度', 'Tab width', '缩进 空格'],
  ['diff', 'gitProject', '项目的 Git 偏好', 'Project Git preferences', '仓库 repo'],
  ['diff', 'gitBranchPrefix', '分支前缀', 'Branch prefix', '分支名 工作树'],
  ['diff', 'gitBase', '新工作树起点', 'New worktree base', '基准分支 工作树 分支起点 HEAD base branch'],
  ['diff', 'gitCommitStyle', '提交偏好', 'Commit style', '提交信息 git'],
  ['diff', 'gitPrStyle', 'PR 偏好', 'Pull request style', 'PR 描述 格式 合并请求'],
  ['diff', 'gitSquash', '压缩合并与移除智能体署名', 'Squash merge & remove agent attribution', '压缩合并 共同署名 squash merge co-author'],
  ...Object.entries(shortcutNames).map<Keyword>(([action, [zh, en, keywords]]) =>
    ['keys', 'key-' + action, zh + '快捷键', en + ' shortcut', keywords + ' ' + zh + ' ' + en + ' 热键 hotkey']),
  ['find', 'findThreads', '搜索对话', 'Search chats', '快速查找 搜索对话 快速打开 quick open ctrl k ⌘k'],
  ['find', 'findMode', '匹配方式', 'Match mode', '模糊搜索 精确查找 快速搜索 fuzzy'],
  ['find', 'findLimit', '结果数量', 'Search result limit', '快找数量'],
  ['environment', 'defaultMode', '新会话默认权限', 'Default permission mode', '授权 完全访问 审批 监督 自动接受编辑 默认运行模式 full access permissions'],
  ['environment', 'worktree', '新建工作树', 'New worktree', '会话隔离 线程 git'],
  ['environment', 'cleanup', '归档与工作树清理', 'Worktree cleanup', '保留天数 清理策略 合并后删除 archive retention'],
  ['environment', 'idle', '闲置回收时间', 'Idle agent timeout', '回收进程 空闲'],
  ['environment', 'awake', '保持主机唤醒', 'Keep awake', '防休眠 睡眠 电源 keep awake sleep'],
  ['terminal', 'terminalTheme', '终端配色', 'Terminal colors', '终端主题 深色'],
  ['terminal', 'terminalFontSize', '终端字号', 'Terminal font size', '终端字体 shell 字体大小'],
  ['terminal', 'terminalLineHeight', '终端行高', 'Terminal line height', '行距'],
  ['terminal', 'terminalCursor', '光标形状', 'Cursor style', '竖线 方块 下划线'],
  ['terminal', 'terminalBlink', '光标闪烁', 'Blink cursor', '光标动画'],
  ['terminal', 'terminalFocus', '终端自动聚焦', 'Focus terminal', '打开后输入 shell 焦点'],
  ['terminal', 'terminalScrollback', '终端回看行数', 'Terminal scrollback', '终端历史 缓存行数 滚动'],
  ['browser', 'browserHome', '浏览器主页', 'Browser home page', '首页 默认地址 本地预览 localhost'],
  ['browser', 'browserLinks', '链接打开方式', 'Open web links', '浏览器 链接 默认浏览器 外部 预览 URL'],
  ['browser', 'browserSize', '预览尺寸', 'Preview size', '桌面 移动端 手机 宽度 视口 缩放 desktop scale mobile'],
  ['sidebar', 'sidebarView', '侧栏视图', 'Sidebar view', '侧边栏 分组 最近 活跃'],
  ['sidebar', 'sidebarOrder', '项目排序', 'Project order', '名称 手动顺序'],
  ['sidebar', 'sidebarSummary', '收起后显示统计', 'Collapsed project counts', '待处理数量 运行数量'],
  ['sidebar', 'sidebarBranch', '显示分支和工作树', 'Show branches & worktrees', '侧栏分支'],
  ['sidebar', 'sidebarLimit', '每个项目显示的对话数', 'Chats per project', '显示数量'],
  ['sidebar', 'sidebarPins', '置顶项目', 'Pinned projects', '排序 上移 下移 pin'],
  ['network', 'remote', '远程访问开关', 'Remote access', '远程操作 网络访问 连接地址 局域网 手机端'],
];

const aliases: Record<string, string> = {
  keys: '自定义快捷键 按键组合 重置键位 改键 绑定 热键 keybindings hotkeys keyboard shortcuts',
  device: '设置 通用 general 设备偏好 外观与设备', chat: '对话 对话与模型 chat models',
  sidebar: '项目与侧栏 project sidebar', providers: 'agent provider executable program CLI 供应商 厂商 检测 安装 路径 程序位置 智能体程序 智能提供方 提供商 模型',
  instances: '账号 账户 实例 登录 供应商 profile provider login 切换账号 API',
  bots: '机器人 飞书 Telegram 企业微信 钉钉 Slack Discord IM 卡片审批 钉钉卡片 企微卡片 审批卡片 离线收件 离线任务 收件机 自托管 公网回调 回调地址 接入平台 机器人Webhook 接入自检 故障排查 平台凭据 验签失败 检查平台 bot diagnostics troubleshooting Caddy HTTPS public callback bot webhook offline receiver approval cards',
  triggers: '自动化 定时与 Webhook 工作流 日程 计划任务 自动任务 workflow schedule cron',
  environment: '线程与工作树 新线程默认运行模式 session threads', devices: '已配对设备 连接设备 手机 共享',
  privacy: '隐私 遥测 导出 使用统计 privacy telemetry', hosts: '多台主机 管理环境 host environments',
  about: '版本 version 诊断 帮助 更新 Ruddan', diff: 'diff 文件对比 PR 拉取请求 代码审查',
  notices: '通知设置 消息提醒 web push', pairing: '配对码 二维码 分享 访客 撤销 pair QR code',
  rules: '全部环境 批量修改 多环境设置 all environments',
};

export interface SearchTarget { panel: string; label: string; name: string; to: string; keywords: string }
const normalize = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[\s·._&/-]+/g, '');

export function settingTargets(items: MaybeSection[], en: boolean, links: [string, string, string][],
  options: { agent: boolean; git: boolean; host: boolean; desktopAlerts?: boolean }) {
  const result: SearchTarget[] = [];
  const canPickProvider = items.some(item => item && item[0] === 'providers');
  for (const item of items) {
    if (!item) continue;
    const [panel, name] = item;
    const to = '/settings?panel=' + panel;
    result.push({ name, label: name, to, panel, keywords: aliases[panel] ?? '' });
    for (const [area, key, zh, english, words] of rows) {
      if (panel !== area || (!options.git && key.startsWith('git')) ||
        (!options.agent && (key === 'defaultModel' || key === 'defaultWork' || key.startsWith('model-'))) ||
        (!options.host && area === 'environment')) continue;
      result.push({ panel, label: en ? english : zh, name, to: to + '&setting=' + key,
        keywords: [words, zh, english, key,
          key === 'defaultModel' && !canPickProvider ? 'Opus Sonnet Claude Codex OpenAI Anthropic GPT' : ''].join(' ') });
    }
  }
  for (const [panel, label, to] of links) {
    result.push({ panel, label, name: label, to, keywords: aliases[panel] ?? '' });
    if (panel === 'notices' && options.desktopAlerts) {
      result.push({ panel, label: en ? 'macOS notifications' : 'macOS 系统通知', name: label, to: to + '?focus=desktop',
        keywords: 'macOS 系统通知 Mac通知 通知权限 允许系统通知 桌面通知 桌面提醒 通知授权 Mac alerts macOS notifications desktop notifications system alerts notification permission' });
    }
  }
  return result;
}

export function findSettings(targets: SearchTarget[], query: string) {
  const needle = normalize(query);
  if (!needle) return [];
  // Treat "Claude强度" and "Claude 强度" alike. Keep 5.5 and hyphenated model names intact.
  const terms = query.toLowerCase().normalize('NFKC').match(/[\p{Script=Han}]+|[^\p{Script=Han}\s]+/gu)
    ?.map(t => normalize(t).replace(/^的/, '')).filter(Boolean) ?? [];
  return targets.map(target => {
    const label = normalize(target.label);
    const keywords = normalize(target.keywords);
    const section = normalize(target.name);
    const all = label + keywords + section;
    // Whole words rank ahead of substring collisions such as "board shortcut" in "keyboard shortcuts".
    const words = target.keywords.toLowerCase().split(/[\s./_-]+/);
    const score = label === needle || section + label === needle ? 8 : label.startsWith(needle) ? 7 : label.includes(needle) ? 6 :
      terms.length && terms.every(t => label.includes(t)) ? 5 :
      terms.length && terms.every(t => words.includes(t) || label.includes(t)) ? 4 :
      keywords.includes(needle) ? 3 :
      terms.length && terms.every(t => all.includes(t)) ? 2 : 0;
    return { target, score };
  }).filter(x => x.score).sort((a, b) => b.score - a.score).map(x => x.target);
}
