import { useEffect, useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useTransport } from '../../app/transport.tsx';
import { useLocale } from '../../lib/i18n/index.ts';
import { MAX_ROUTES, routeAddress, type DeviceRoute } from '../../lib/browser-routes.ts';

export function DeviceRoutes() {
  const transport = useTransport();
  const routes = transport.session?.kind === 'device' ? transport.deviceRoutes : undefined;
  const en = useLocale() === 'en';
  const [items, setItems] = useState<DeviceRoute[]>();
  const [address, setAddress] = useState('');
  const [priority, setPriority] = useState(1);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [current, setCurrent] = useState(routes?.current());
  useEffect(() => {
    if (!routes) return;
    let active = true;
    void routes.list().then(list => { if (active) setItems(list); });
    const unsubscribe = transport.subscribe(event => {
      if (event.type === 'connection.health') setCurrent(event.state === 'online' ? routes.current() : undefined);
    });
    return () => { active = false; unsubscribe(); };
  }, [routes, transport]);
  if (!routes || !items) return null;
  const labels = en ? ['Preferred', 'Normal', 'Backup'] : ['优先', '常规', '备用'];
  async function save(next: DeviceRoute[]) {
    if (!routes || busy) return;
    setBusy(true);
    try {
      const persisted = await routes.save(next);
      setItems(await routes.list());
      setAddress('');
      setNotice(persisted ? (en ? 'Saved for the next connection.' : '已保存，下次连接时生效。')
        : (en ? 'Only available on this page.' : '仅在当前页面有效。'));
    } catch { setNotice(en ? 'Could not save routes.' : '无法保存连接地址。'); }
    finally { setBusy(false); }
  }
  return <section className="m-settings__group">
    <h2 data-section="routes">{en ? 'Connection routes' : '连接地址'}</h2>
    <p className="m-form__hint">{en ? 'Only add trusted addresses for this host. The winning route receives your device credential. The fastest response within a priority group wins.' :
      '只添加你信任的同一主机地址。选中的地址会收到设备凭据。同一优先级内，先响应的可用地址优先。'}</p>
    {[{ url: routes.primary, priority: 1 }, ...items].map(({ url, priority }, index) =>
      <div className="m-set-row" key={url}>
        <div className="m-set-row__text">
          <span className="m-set-row__label" style={{ overflowWrap: 'anywhere' }}>{new URL(url).host}</span>
          <span className="m-set-row__hint">{labels[priority]}{index === 0 && (en ? ' · Original' : ' · 初始地址')}{current === url && (en ? ' · In use' : ' · 使用中')}</span>
        </div>
        {index > 0 && <Button size="sm" disabled={busy} onClick={() => void save(items.filter(item => item.url !== url))}>{en ? 'Remove' : '移除'}</Button>}
      </div>)}
    {current && current !== routes.primary && !items.some(item => item.url === current) && <p className="m-form__hint">
      {en ? 'This connection still uses the removed address until you reconnect.' : '当前连接仍在使用已移除的地址，重新连接后切换。'}
    </p>}
    {items.length < MAX_ROUTES && <form className="m-set-inline" onSubmit={event => {
      event.preventDefault();
      const url = routeAddress(address.trim(), routes.primary);
      if (!url) return setNotice(en ? 'Enter a trusted HTTPS origin without a path, query or credentials.' : '请输入可信的 HTTPS 地址，去掉路径、查询参数和登录信息。');
      if (url === routes.primary || items.some(r => r.url === url)) return setNotice(en ? 'Already added.' : '已添加这个地址。');
      void save([...items, { url, priority }]);
    }}>
      <Input aria-label={en ? 'Host address' : '主机地址'} placeholder="https://ruddan.example" type="url" required
        disabled={busy} value={address} onChange={e => setAddress(e.target.value)} />
      <select aria-label={en ? 'Priority' : '优先级'} className="m-select" value={priority} disabled={busy} onChange={e => setPriority(Number(e.target.value))}>
        {labels.map((label, index) => <option key={label} value={index}>{label}</option>)}
      </select>
      <Button type="submit" disabled={busy || !address.trim()}>{en ? 'Add address' : '添加地址'}</Button>
    </form>}
    <p role="status" className="m-form__hint">{notice}</p>
  </section>;
}
