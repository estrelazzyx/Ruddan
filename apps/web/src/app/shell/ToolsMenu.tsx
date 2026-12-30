import { useEffect, useState, type MouseEvent } from 'react';
import { Dialog } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link, useLocation } from '../../lib/router.ts';
import { dismissTools, MANAGE_HOSTS, openTools, selectTool, useHostsVisit, useToolsDialog } from '../../lib/tools-history.ts';
import { useMediaQuery, usePhoneLayout } from '../../features/threads/shared/hooks.ts';
import { useTransport } from '../transportContext.ts';
import { showDispatch } from '../../features/dispatch/access.ts';
import { useInboxEnvironments } from '../../features/inbox/InboxEnvironments.tsx';
import type { AppRoute } from '../routes.tsx';
import { Icon, type Glyph } from './Icon.tsx';
import './ToolsMenu.css';

const shortcuts = [
  ['/review', 'review', '查看文件改动与差异', 'Review file changes'],
  ['/worktrees', 'branch', '管理项目副本，释放空间', 'Manage checkouts and free up space'],
  ['/diagnostics', 'chart', '查费用、运行记录和连接问题', 'Check costs, activity and connections'],
] as const;

export function ToolsMenu({ routes, compact }: { routes: AppRoute[]; compact: boolean }) {
  const phone = usePhoneLayout();
  // 手机横屏可切换到侧栏，触摸时仍应先返回到打开工具的页面。
  const landscape = useMediaQuery('(pointer: coarse) and (min-width: 640px) and (max-height: 480px)');
  const tracked = useToolsDialog();
  const managing = useHostsVisit();
  const [local, setLocal] = useState(false);
  const open = local || tracked;
  const locale = useLocale();
  const en = locale === 'en';
  const { path } = useLocation();
  const links = useInboxEnvironments();
  const root = useTransport();
  const items: { to: string; icon: Glyph; title: string; detail: string }[] = shortcuts.flatMap(([to, icon, description, english]) => {
    const page = routes.find(row => row.path === to);
    return page ? [{ to, icon, title: page.title[locale], detail: en ? english : description }] : [];
  });
  if (links && showDispatch(root, links.hosts)) items.push({
    to: '/dispatch', icon: 'branch', title: en ? 'Send a task' : '跨环境派活',
    detail: en ? 'Choose a computer or view queued tasks' : '指定电脑和项目，查看排队任务',
  });
  if (links) items.push({
    to: MANAGE_HOSTS, icon: 'monitor',
    title: en ? 'Manage environments' : '管理环境',
    detail: en ? 'Connect computers to one inbox' : '连接其他电脑，汇总待办',
  });
  const current = items.find(row => row.to === MANAGE_HOSTS ? managing : path === row.to || path.startsWith(row.to + '/'));
  const title = en ? 'Tools' : '工具';
  useEffect(() => setLocal(false), [path]);
  if (!items.length) return null;
  const show = () => { if (!(phone || landscape) || !openTools()) setLocal(true); };
  const close = () => { if (tracked) dismissTools(); else setLocal(false); };
  const choose = (event: MouseEvent<HTMLAnchorElement>) => {
    if (tracked) selectTool(event);
    else setLocal(false);
  };
  return <>
    <button className="m-app__link m-icon-button m-tools-trigger" type="button" title={title}
      aria-label={title} aria-description={items.map(item => item.title).join(en ? ', ' : '、')}
      aria-haspopup="dialog" aria-expanded={open} aria-current={current && !managing ? 'true' : undefined}
      onClick={show}>
      <Icon name="tools" size={18} />{!compact && <span>{title}</span>}
    </button>
    <Dialog historyBacked={tracked} open={open} onClose={close} className="m-tools" title={title}
      headerAction={<button type="button" className="m-icon-button" onClick={close} aria-label={en ? 'Close' : '关闭'}><Icon name="close" /></button>}>
      {items.map(item => <Link key={item.to} to={item.to} onClick={choose} aria-current={item === current ? 'page' : undefined}>
        <Icon name={item.icon} size={20} />
        <span>{item.title}<small>{item.detail}</small></span>
        <Icon name={item === current ? 'check' : 'right'} size={15} />
      </Link>)}
    </Dialog>
  </>;
}
