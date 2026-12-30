import { lazy, Suspense, useEffect } from 'react';
import { useTransport, useTransportStatus } from '../../app/transport.tsx';
import { Link, navigate, parseHash } from '../../lib/router.ts';
import { isHost } from './model.ts';
import { useWelcomeText } from './messages.ts';

const Wizard = lazy(() => import('./Wizard.tsx'));

/** 只有裸首页会请求首启状态。显式访问收件箱、其他深链接和分享链接均不重定向。 */
export function StartPage() {
  const client = useTransport();
  const t = useWelcomeText();
  useEffect(() => {
    let current = true;
    const go = (start: boolean) => {
      if (current && parseHash(window.location.hash).path === '/') {
        navigate(start ? '/welcome' : '/inbox', { replace: true });
      }
    };
    if (isHost(client)) {
      void client.call('onboarding.get', {}).then(v => go(v.automatic)).catch(() => go(false));
    } else go(false);
    return () => { current = false; };
  }, [client]);
  return <p role="status">{t.loading}</p>;
}

export default function WelcomePage() {
  const client = useTransport();
  const status = useTransportStatus();
  const t = useWelcomeText();
  if (client.kind !== 'live' || client.session || (status === 'online' && !isHost(client))) return <div className="m-page">
    <p role="status">{t.unavailable}</p>
    <Link to="/inbox">{t.inbox}</Link>
  </div>;
  return <Suspense fallback={<p role="status">{t.loading}</p>}><Wizard /></Suspense>;
}
