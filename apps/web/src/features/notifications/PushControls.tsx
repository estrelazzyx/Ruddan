import { desktopBridge } from './desktop.ts';
import { useEffect, useState } from 'react';
import { Badge, Button, Dialog, Input } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { useTransportCall } from '../threads/shared/hooks.ts';
import { PUSH_CHANGE, disablePush, enablePush, pushSupported, registrationId, rememberPush } from './push.ts';

export function PushControls({ enabled }: { enabled: boolean }) {
  const en = useLocale() === 'en';
  const transport = useTransport();
  const [id, setId] = useState(() => registrationId(transport));
  const [subject, setSubject] = useState('');
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const status = useTransportCall('push.status', id ? { id } : {}, [id]);
  const data = status.data;
  const host = data?.host;
  const key = data?.applicationServerKey;
  const desktop = desktopBridge();
  const canSubscribe = !desktop && pushSupported();
  useEffect(() => {
    const refresh = () => {
      setId(registrationId(transport));
      status.reload();
    };
    window.addEventListener(PUSH_CHANGE, refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(PUSH_CHANGE, refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [transport, status.reload]);
  useEffect(() => { if (host?.subject) setSubject(host.subject); }, [host?.subject]);
  const act = async (action: 'configure' | 'stop' | 'on' | 'off') => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'configure') {
        const raw = subject.trim();
        await transport.call('push.configure', { subject: raw.includes('@') && !raw.includes(':') ? 'mailto:' + raw : raw });
      } else if (action === 'stop') {
        await transport.call('push.configure', { subject: null });
        if (id) rememberPush(transport);
        setSubject('');
        setStopping(false);
      } else if (action === 'on' && key) await enablePush(transport, key, en);
      else if (action === 'off' && id) await disablePush(transport, id);
    } catch (e) {
      setError(e instanceof DOMException ? (en ? 'Browser push is unavailable. Check site permissions and HTTPS.' : '浏览器推送不可用，请检查站点权限与 HTTPS。')
        : e instanceof Error ? e.message : (en ? 'Unable to save push settings.' : '无法保存推送设置。'));
    } finally {
      setBusy(false);
      status.reload();
    }
  };
  return <div className="m-push-settings">
    <div className="m-notice-actions">
      <strong>{en ? 'Background Web Push' : '浏览器后台推送'}</strong>
      <Badge tone={data?.registered && enabled ? 'success' : 'neutral'}>{data?.registered
        ? enabled ? (en ? 'Subscribed' : '已订阅') : (en ? 'Paused' : '已暂停')
        : (en ? 'Not subscribed' : '未订阅')}</Badge>
    </div>
    <p className="m-form__hint">{en
      ? 'Allow this host to send encrypted alerts through the browser push service even when this tab is closed. Use a trusted device.'
      : '开启后，即使页面关闭，主机也能通过浏览器推送服务发送加密提醒。请只在可信设备上订阅。'}</p>
    {host && <details open={!host.subject}>
      <summary>{en ? 'Host settings' : '主机设置'} · {host.count} {en ? 'subscriptions' : '个订阅'}</summary>
      <label className="m-set-inline__field">
        <span className="m-form__label">{en ? 'Push service contact' : '推送服务联络地址'}</span>
        <Input type="text" placeholder="admin@example.org" autoComplete="off" value={subject} maxLength={300}
          onChange={event => setSubject(event.target.value)} disabled={busy} />
      </label>
      <p className="m-form__hint">{en ? 'An email or HTTPS contact page is included in requests to browser push services. Keys are stored in the system credential store.'
        : '填写电子邮箱或 HTTPS 联络页面。主机向浏览器推送服务发送请求时会附上此地址。密钥保存在系统凭据库。'}</p>
      <div className="m-set-inline">
        <Button size="sm" disabled={busy || !subject.trim() || host.subject === subject.trim()} onClick={() => void act('configure')}>
          {host.subject ? (en ? 'Save contact' : '保存联络地址') : (en ? 'Set up Web Push' : '启用主机推送')}
        </Button>
        {host.subject && <Button size="sm" variant="danger" disabled={busy} onClick={() => setStopping(true)}>
          {en ? 'Disable all push' : '停用全部推送'}
        </Button>}
      </div>
    </details>}
    {host && host.cleanupPending > 0 && <small>{en ? 'Unlock the system credential store to finish cleanup.' : '有凭据待清理，请保持系统凭据库解锁，主机会自动重试。'}</small>}
    {data && !key && !host && <small>{en ? 'Set up Web Push on the host first.' : '请先在主机上启用推送。'}</small>}
    {key && desktop && <small>{en ? 'To receive push on another device, subscribe in its browser.'
      : '要在其他设备接收后台推送，请在对应设备的浏览器中订阅。'}</small>}
    {key && !desktop && !canSubscribe && <small>{en ? 'Use HTTPS on a browser that supports Web Push. On iOS, open the app from the Home Screen.'
      : '请在支持推送的浏览器中使用 HTTPS。iOS 设备请从主屏幕打开应用。'}</small>}
    {key && (canSubscribe || data?.registered) && <div>
      <Button size="sm" variant={data?.registered ? 'secondary' : 'primary'} disabled={busy || (!data?.registered && !enabled)}
        onClick={() => void act(data?.registered ? 'off' : 'on')}>
        {data?.registered ? (en ? 'Unsubscribe this browser' : '取消此浏览器订阅') : (en ? 'Subscribe this browser' : '订阅此浏览器')}
      </Button>
    </div>}
    {(error || status.error) && <div role="alert" className="m-error">{error || status.error?.message}</div>}
    <Dialog open={stopping} onClose={() => setStopping(false)} title={en ? 'Disable Web Push on this host?' : '停用主机推送？'} footer={<>
      <Button disabled={busy} onClick={() => setStopping(false)}>{en ? 'Cancel' : '取消'}</Button>
      <Button disabled={busy} variant="danger" onClick={() => void act('stop')}>{en ? 'Remove subscriptions' : '停用并移除订阅'}</Button>
    </>}>
      <p>{en ? 'All browsers will need to subscribe again. Notification history and inbox items will stay on the host.'
        : '所有浏览器都需要重新订阅。主机仍会保留通知记录和待办。'}</p>
      {error && <div role="alert">{error}</div>}
    </Dialog>
  </div>;
}
