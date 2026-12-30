import { Button } from '@marina/ui';
import { useTransport } from '../../app/transportContext.ts';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { useInboxEnvironments } from '../inbox/InboxEnvironments.tsx';
import { canDispatch } from './access.ts';

const load = () => import('./DispatchPage.tsx').then(module => module.default);

export default function DispatchEntry() {
  const en = useLocale() === 'en';
  const links = useInboxEnvironments();
  const root = useTransport();
  const { Component, failed, retry } = useLazyComponent(load);
  const allowed = !!links && canDispatch(root);
  if (allowed && Component) return <Component />;
  return <section className="m-page">
    <h1>{en ? 'Send a task' : '跨环境派活'}</h1>
    <p role="status">{!allowed ? (en ? 'This device cannot send tasks.' : '当前设备无权派活。') :
      failed ? (en ? 'Could not load the task queue.' : '无法加载任务队列。') : (en ? 'Loading…' : '正在加载…')}</p>
    {allowed && failed && <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>}
    <Link className="m-jump-back" to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
  </section>;
}
