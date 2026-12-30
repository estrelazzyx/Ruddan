import { useLocale } from '../../lib/i18n/index.ts';
import { connectionChecks } from './connection-checks.ts';
import './connection-help.css';

/** 配对前也可打开，纯本地说明，不需要连接、授权或探测。 */
export function ConnectionHelp({ reason }: { reason?: string }) {
  const locale = useLocale();
  const en = locale === 'en';
  return <details className="m-connection-help">
    <summary>{en ? 'Troubleshoot a connection' : '连接失败排查指南'}</summary>
    <p>{en ? 'These are possible causes. Follow the checks that match your situation.' : '以下是可能的原因，请根据实际情况逐项核对。'}</p>
    <dl>
      {connectionChecks(locale, reason).map(check => <div key={check.topic}>
        <dt>{check.label}</dt>
        <dd>{check.action}</dd>
      </div>)}
    </dl>
  </details>;
}
