/** FR-OPS-03 只为命令面板准备线程名称和定位信息，不复制整份线程摘要。 */
import type { Locale } from '../../lib/i18n/index.ts';
import type { ThreadSummary } from '../../lib/transport.ts';
import { chatLink, type ChildOpen } from '../threads/shared/family.ts';

type Choice = { id: string; label: string; keywords: string; detail: string; to: string };
const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

function validId(id: string): boolean {
  // 保留需要 URL 编码的字符。孤立代理项会让 encodeURIComponent 抛错。
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && id === id.trim() &&
    !controls.test(id) && !/^(?:[\\/]|[a-z]:[\\/])|:\/\/|(?:^|[\\/])\.{1,2}(?:[\\/]|$)/i.test(id);
}

function caption(value: string | null, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  // 老版本可能把目录直接用作标题。面板不显示目录，也不将其作为隐藏关键词。
  if (!text || /(?:^|[\s:：("'（])(?:~?\/|[a-z]:[\\/]|\.{1,2}\/)|\\|:\/\//i.test(text)) return fallback;
  return text;
}

export function threadChoices(threads: readonly ThreadSummary[], locale: Locale, childOpen: ChildOpen = 'split', side = false): Choice[] {
  const en = locale === 'en';
  const pinned: Choice[] = [];
  const normal: Choice[] = [];
  const visible = new Map<string, ThreadSummary>();
  const groups = new Map<string, Choice[]>();
  for (const thread of threads) {
    if (!thread || thread.isArchived !== false || !validId(thread.id) || visible.has(thread.id)) continue;
    const driver = thread.driverId;
    if (typeof driver !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(driver)) continue;
    visible.set(thread.id, thread);
  }
  for (const thread of visible.values()) {
    const driver = thread.driverId;
    const label = caption(thread.title, en ? 'Untitled thread' : '未命名线程');
    const temporary = thread.projectId === null;
    const project = temporary ? (en ? 'Temporary thread' : '临时线程')
      : caption(thread.projectTitle, en ? 'Untitled project' : '未命名项目');
    const role = thread.delegatedFrom ? ['子对话', 'Child chat', '委派 子任务 delegated'] :
      thread.sideOf ? ['侧边聊天', 'Side chat', '侧聊'] :
      thread.childCount ? ['主对话', 'Parent chat', '主线程 main chat'] : null;
    const tag = thread.delegatedFrom && thread.taskNumber ? ' #' + thread.taskNumber : '';
    const detail = (role ? role[en ? 1 : 0] + tag + ' · ' : '') + project + ' · ' + driver;
    const keywords = ['thread threads chat conversation 线程 对话 切换', project, driver, role?.join(' ') ?? '', tag,
      temporary ? 'temporary 临时' : 'project 项目', thread.isPinned ? 'pinned 置顶' : ''].join(' ').trim();
    const to = chatLink(thread, childOpen, { visible, side });
    const choice = { id: 'thread:' + thread.id, label, detail, keywords, to };
    (thread.isPinned ? pinned : normal).push(choice);
    const key = label + '\0' + detail;
    const group = groups.get(key);
    if (group) group.push(choice);
    else groups.set(key, [choice]);
  }
  // 显示名完全相同时才附加序号。不能用项目标识区分，它可能就是本机绝对路径。
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.forEach((choice, index) => {
      const suffix = ' #' + (index + 1);
      choice.detail += suffix;
      choice.keywords += suffix;
    });
  }
  return [...pinned, ...normal];
}
