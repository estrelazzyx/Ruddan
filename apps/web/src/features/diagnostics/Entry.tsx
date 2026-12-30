import { Button } from '@marina/ui';
import { useLocale } from '../../lib/i18n/index.ts';
import { Link } from '../../lib/router.ts';
import { useLazyComponent } from '../../lib/useLazyComponent.ts';
import { ConnectionHelp } from './ConnectionHelp.tsx';

const loadDiagnostics = () => import('./DiagnosticsPage.tsx').then(module => module.default);

/** FR-OPS-09。初次断网且没有离线缓存时仍可打开内置排查指南，并能返回或重试。 */
export default function DiagnosticsEntry() {
  const en = useLocale() === 'en';
  const { Component, failed, retry } = useLazyComponent(loadDiagnostics);
  if (Component) return <Component />;
  if (!failed) return <p role="status">{en ? 'Loading diagnostics…' : '正在加载诊断页…'}</p>;
  return <div className="m-page m-diag-unavailable">
    <h1>{en ? 'Diagnostics' : '诊断'}</h1>
    <p role="alert">{en ? 'The diagnostics page could not load. Check your connection and try again.' :
      '暂时无法加载诊断页。请检查网络连接后重试。'}</p>
    <ConnectionHelp />
    <div className="m-page-head__side">
      <Button onClick={retry}>{en ? 'Retry' : '重试'}</Button>
      <Link to="/inbox">{en ? 'Back to inbox' : '返回收件箱'}</Link>
    </div>
  </div>;
}
