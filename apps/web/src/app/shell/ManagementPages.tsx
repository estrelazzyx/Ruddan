import type { ComponentType } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';

/** 不在会话首屏拉取管理表单，网络恢复后允许从当前路由重试。 */
function page(load: () => Promise<ComponentType>) {
  return function ManagementPage() {
    const en = useLocale() === 'en';
    const { Component, failed, retry } = useLazyComponent(load);
    if (Component) return <Component />;
    if (!failed) return <p role="status">{en ? 'Loading…' : '正在加载…'}</p>;
    return <section className="m-page m-manage m-error" role="alert">
      <span>{en ? 'Could not load this page. Check the connection and try again.' : '暂时无法加载此页。请检查连接后重试。'}</span>
      <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
      <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
    </section>;
  };
}

export { default as SettingsPage } from '../../features/settings/SettingsPage.tsx';
export const ThreadListPage = page(() => import('../../features/threads/list/ThreadListPage.tsx').then(module => module.default));
export const ReviewQueuePage = page(() => import('../../features/review/queue/ReviewQueuePage.tsx').then(module => module.default));
export const PairingPage = page(() => import('../../features/pairing/PairingPage.tsx').then(module => module.default));
export const WorktreesPage = page(() => import('../../features/git/WorktreesPage.tsx').then(module => module.default));
