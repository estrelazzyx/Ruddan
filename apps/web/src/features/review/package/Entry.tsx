import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useLazyComponent } from '../../../lib/useLazyComponent.ts';
import { Link } from '../../../lib/router.ts';

const loadReview = () => import('./ReviewPage.tsx').then(module => module.default);

/** 文件审查工具仅在查看变更时载入。切换网络时重试不会影响会话。 */
export default function ReviewEntry() {
  const en = useLocale() === 'en';
  const { Component: Review, failed, retry } = useLazyComponent(loadReview);
  if (Review) return <Review />;
  if (!failed) return <div className="m-page" aria-busy="true" role="status">{en ? 'Loading changes…' : '正在加载变更…'}</div>;
  return <section className="m-page m-error" role="alert">
    <span>{en ? 'Could not load the changes view.' : '暂时无法加载变更页。'}</span>
    <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
    <Link to="/threads">{en ? 'Back to threads' : '返回线程列表'}</Link>
  </section>;
}
