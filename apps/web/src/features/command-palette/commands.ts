/**
 * 命令面板里有哪些命令（FR-OPS-03）：能去的页面、新建线程，以及这台设备的外观与语言。
 * 危险的操作（删线程、改权限）不放进面板：那些要在看得见上下文的地方做。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTransport, useTransportStatus, useRemoteSession } from '../../app/transport.tsx';
import { ROUTES, routeAvailable } from '../../app/routes.tsx';
import { updateDeviceSettings, useDeviceSettings } from '../../lib/deviceSettings.ts';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { navigate } from '../../lib/router.ts';
import { openHostManager } from '../../lib/tools-history.ts';
import { pathMessages } from '../settings/provider-path-messages.ts';
import { canManagePaths } from '../settings/provider-path.ts';
import { canManageTriggers } from '../settings/triggers/available.ts';
import { canManageBots } from '../settings/bots/available.ts';
import { canManageInstances } from '../settings/provider-instance.ts';
import { instanceMessages } from '../settings/instance-messages.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { settingsMessages } from '../settings/messages.ts';
import { diagnosticChoices } from './destinations.ts';
import { workspaceEntries } from '../threads/workspace/quick-actions.ts';
import { startChat } from '../threads/new/chat-entry.ts';
import { useThreadSearch } from './thread-search.ts';
import { paletteMessages } from './messages.ts';

export type CommandGroup = 'navigate' | 'appearance' | 'thread';

export interface Command {
  id: string;
  group: CommandGroup;
  label: string;
  keywords: string;
  detail?: string;
  /** 现在正生效的那一个（比如当前的外观）。 */
  current?: boolean;
  run: () => void;
}

const toolKeywords = '工具 更多 tools more ';
const shortcuts: Record<string,string> = {
  '/welcome': 'setup onboarding quickstart 首启 入门 向导',
  '/inbox': 'tasks pending approvals questions 待办 审批 提问',
  '/threads': 'conversation chat archive list project 线程 对话 会话 列表 归档 项目',
  '/review': toolKeywords + 'changes git diff code review 代码审查 变更 差异 批注 暂存',
  '/worktrees': toolKeywords + 'git worktrees branches 工作树 分支',
  '/notifications': 'alerts notifications history 通知记录 已读 未读 消息',
  '/diagnostics': toolKeywords + 'diagnostics troubleshooting 诊断 排查 连接',
  '/settings/pairing': 'pairing devices share guests 配对 设备 手机 共享 访客 权限 会话 撤销',
  '/settings/notifications': 'alerts web push reminders quiet hours 通知设置 系统通知 推送 提醒 免打扰',
};

const workspaceTerms = {
  find: '搜索消息 查找内容 消息正文 聊天记录 全文 find in chat search messages code plans',
  side: '侧聊 侧边对话 临时提问 旁聊 旁支 side chat btw',
  tasks: '子对话 派活 委派 任务 进度 成果 协作 child chats delegate subagents',
  race: '竞速 并行 多方案 胜出 分支 对比 比较 race compare solutions',
  browser: '浏览器 网页 预览 打开网址 browser preview url',
  user: '终端 命令行 shell terminal',
  agent: '智能体终端 agent terminal',
  files: '文件 目录 项目树 文件树 files explorer folder',
  diff: '差异 对比 变更 修改 diff changes',
  pr: '拉取请求 合并请求 pull request merge request',
};

const go = (to: string) => (): void => navigate(to);

export function useCommands(open: boolean): Command[] {
  const t = useT();
  const locale = useLocale();
  const device = useDeviceSettings();
  const transport = useTransport();
  const status = useTransportStatus();
  const session = useRemoteSession();
  const connected = !!useInboxEnvironments();
  const [workspace, setWorkspace] = useState<ReturnType<typeof workspaceEntries>>([]);
  const [picker, setPicker] = useState<HTMLButtonElement | null>(null);
  useEffect(() => {
    // 只引用当前可见、可用的模型入口。关掉搜索后再次核对，绝不替用户选择模型。
    if (!open) return;
    setWorkspace(workspaceEntries(locale === 'en'));
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.m-app__main button[data-model-picker]:enabled')]
      .filter(button => button.getClientRects().length);
    setPicker(buttons.find(button => button.closest('.m-composer')) ?? buttons[0] ?? null);
  }, [open, locale, session]);
  const threads = useThreadSearch(transport, locale, open && device.findThreads && status === 'online', device.childOpen);

  return useMemo<Command[]>(() => {
    const pages: Command[] = [];
    const en = locale === 'en';
    const settings = t(settingsMessages, 'title');
    for (const route of ROUTES) {
      if (!routeAvailable(route, transport)) continue;
      const keywords = 'go open page 页面 前往 打开 ' + (shortcuts[route.path] ?? '');
      const label = route.title[locale];
      pages.push({ id: `go:${route.path}`, group: 'navigate', label, keywords, run: go(route.path) });
      if (route.path === '/threads' && transport.supports('thread.board') && session?.kind !== 'guest' && !session?.guestThreadId) {
        pages.push({id:'chat-board',group:'navigate',label:en?'Chat board':'对话看板',
          keywords:'board kanban tasks delegation 看板 分栏 多智能体 任务 委派',run:go('/threads?view=board')});
      }
      // “新建线程”紧跟在线程页后面。
      if (route.path === '/threads' && (transport.kind !== 'live' || transport.supports('thread.create'))) {
        pages.push({ id: 'new-thread', group: 'navigate', label: t(paletteMessages, 'newThread'), keywords: 'new thread start 新建 开始', run: () => startChat() });
      }
    }
    if (picker) pages.splice(1, 0, {
      id: 'model', group: 'navigate', label: en ? 'Choose a model' : '选择模型',
      detail: en ? 'Message composer' : '对话输入框', keywords: 'model agent provider reasoning effort 切换模型 模型切换 智能体 推理强度',
      run: () => requestAnimationFrame(() => {
        if (!picker.isConnected || picker.disabled || !picker.getClientRects().length || document.querySelector('dialog[open]')) return;
        picker.focus();
        picker.click();
      }),
    });
    for (const { tool, label, purpose, run } of workspace) {
      pages.push({ id: 'workspace:' + tool, group: 'navigate', label, run,
        detail: purpose ?? (en ? 'Open in this chat' : '在当前对话中打开'), keywords: workspaceTerms[tool] });
    }
    for (const { to, ...item } of diagnosticChoices(transport, locale)) {
      pages.push({ ...item, group: 'navigate', run: go(to) });
    }
    if (canManagePaths(transport, false)) {
      pages.push({ id: 'settings:providers', group: 'navigate', label: t(pathMessages, 'title'),
        keywords: 'agent provider program binary executable path Claude Codex OpenCode 智能体 提供方 供应商 模型 程序 可执行文件 路径', run: go('/settings?section=providers') });
    }
    if (canManageInstances(transport, false)) {
      pages.push({ id: 'settings:instances', group: 'navigate', label: t(instanceMessages, 'title'),
        keywords: 'agent account identity profile provider 账号 登录 配置 多账号 身份 智能体 实例 个人 工作', run: go('/settings?section=instances') });
    }
    const setting = (key: string, label: string, keywords: string) => pages.push({
      id: 'settings:' + key, group: 'navigate', label, keywords, detail: settings, run: go('/settings?section=' + key),
    });
    if (!session && canManageTriggers(transport)) {
      setting('triggers', en ? 'Scheduled tasks & webhooks' : '定时任务与 Webhook',
        '定时与 Webhook Schedules & webhooks schedule cron trigger interval workflow 工作流 定时 触发器 计划任务 自动化 外部事件 补跑');
    }
    if (!session && canManageBots(transport)) {
      setting('bots', en ? 'Chat bots' : '聊天机器人', 'chat bots webhook IM 飞书 feishu 钉钉 dingtalk 企业微信 wecom telegram slack discord 机器人 派活 卡片审批 钉钉卡片 企微卡片 离线收件 离线任务 offline receiver cards');
    }
    setting('device', t(settingsMessages, 'deviceTitle'), 'general preferences 语言 离线阅读 设备设置');
    setting('appearance', en ? 'Appearance' : '外观', '字体 主题 字号 深色 theme font');
    setting('chat', en ? 'Chat' : '聊天', '默认模型 推理强度 回车 发送 model effort enter');
    setting('keys', en ? 'Keyboard shortcuts' : '快捷键', '快捷键 改键 keybindings');
    setting('diff', en ? 'Diffs & PRs' : '差异与 PR', '变更对比 分栏 git pull request');
    setting('browser', en ? 'Browser' : '浏览器', '网页 主页 preview');
    setting('terminal', en ? 'Terminal' : '终端', '光标 字体 shell');
    setting('find', en ? 'Quick find' : '快找', '快速查找 匹配 search');
    setting('sidebar', en ? 'Projects' : '项目', '侧边栏 置顶 排序 sidebar');
    setting('devices', en ? 'Devices' : '设备', '我的设备 this device');
    setting('hosts', en ? 'Environments' : '环境', '主机 host');
    setting('about', en ? 'About Ruddan' : '关于 Ruddan', '版本 version');
    setting('quiet', t(settingsMessages, 'pageQuiet'), 'mute do not disturb 免打扰 静音 提醒');
    setting('shortcut', en ? 'Keyboard shortcut' : '命令面板快捷键', 'shortcut keyboard keys cmd ctrl 快捷键 键盘 搜索');
    if (transport.kind !== 'live' || transport.supports('settings.update')) {
      setting('environment', t(settingsMessages, 'threadDefaults'), 'thread defaults 工作树 线程默认 权限 运行模式 休眠 唤醒 回收');
      setting('cleanup', en ? 'Worktree cleanup policy' : '工作树清理策略', 'retention archive worktree 清理 归档 保留天数');
      setting('network', t(settingsMessages, 'networkTitle'), 'remote access addresses network 远程访问 网络 地址 局域网 手机连接');
      setting('privacy', t(settingsMessages, 'telemetryTitle'), 'usage data telemetry privacy 使用数据 遥测 隐私 数据导出');
    }
    if (connected) {
      pages.push({ id: 'settings:all', group: 'navigate', detail: settings, label: en ? 'All environments' : '多环境设置',
        keywords: 'batch host rules all environments 全部环境 多主机 批量设置', run: go('/settings?env=all') });
      pages.push({ id: 'inbox:hosts', group: 'navigate', detail: en ? 'Inbox' : '收件箱', label: en ? 'Manage environments' : '管理环境',
        keywords: toolKeywords + 'add manage environments hosts 添加环境 主机 连接设备', run: openHostManager });
    }
    const appearance: Command[] = [
      { id: 'theme:system', group: 'appearance', label: t(paletteMessages, 'themeSystem'), keywords: 'theme appearance system 外观 主题', current: device.theme === 'system', run: () => updateDeviceSettings({ theme: 'system' }) },
      { id: 'theme:light', group: 'appearance', label: t(paletteMessages, 'themeLight'), keywords: 'theme appearance light 外观 主题 浅色', current: device.theme === 'light', run: () => updateDeviceSettings({ theme: 'light' }) },
      { id: 'theme:dark', group: 'appearance', label: t(paletteMessages, 'themeDark'), keywords: 'theme appearance dark 外观 主题 深色', current: device.theme === 'dark', run: () => updateDeviceSettings({ theme: 'dark' }) },
      { id: 'locale:zh', group: 'appearance', label: '简体中文', keywords: 'language locale chinese 中文 语言', current: device.locale === 'zh-CN', run: () => updateDeviceSettings({ locale: 'zh-CN' }) },
      { id: 'locale:en', group: 'appearance', label: 'English', keywords: 'language locale english 语言 英文', current: device.locale === 'en', run: () => updateDeviceSettings({ locale: 'en' }) },
      {
        id: 'color-blind',
        group: 'appearance',
        label: t(paletteMessages, device.colorBlindFriendly ? 'colorBlindOff' : 'colorBlindOn'),
        keywords: 'color blind accessible diff 色弱 颜色 无障碍',
        run: () => updateDeviceSettings({ colorBlindFriendly: !device.colorBlindFriendly }),
      },
    ];
    const choices = [...pages, ...appearance];
    for (const { to, ...thread } of threads ?? []) {
      choices.push({ ...thread, group: 'thread', run: go(to) });
    }
    return choices;
  }, [t, locale, device, transport, status, session, threads, connected, picker, workspace]);
}
