import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { browserHome, webAddress } from '../../../lib/browser-address.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import { Link } from '../../../lib/router.ts';
import { useDesktopTools } from '../../../app/shell/dock-layout.ts';
import { previewViewport, zoomOptions, type PreviewZoom } from './viewport.ts';
import './browser.css';

const settingsPath = '/settings?panel=browser';


export function BrowserPane({ initial }: { initial?: string }) {
  const en = useLocale() === 'en';
  const { browserSize } = useDeviceSettings();
  const [size, setSize] = useState(browserSize);
  const desktop = useDesktopTools();
  const [zoom, scale] = useState<PreviewZoom>(0);
  const [bounds, sizePanel] = useState({w:0, h:0});
  const viewport = useRef<HTMLDivElement>(null);
  const frame = previewViewport(size, desktop, bounds.w, bounds.h, zoom);
  const [home] = useState(browserHome);
  const first = () => initial ? webAddress(initial, location.origin) ?? '' : home;
  const [draft, type] = useState(first);
  const [history, push] = useState(() => ({ urls: [first()], index: 0 }));
  const [refresh, update] = useState(0);
  const [error, warn] = useState(false);
  const [loading, pending] = useState(!!first());
  const [slow, show] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const current = history.urls[history.index] ?? '';
  const hasPage = !!current;
  useLayoutEffect(() => {
    if (!hasPage) return;
    const node = viewport.current!;
    const measure = () => sizePanel(prev => prev.w === node.clientWidth && prev.h === node.clientHeight
      ? prev : {w:node.clientWidth, h:node.clientHeight});
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasPage]);
  const go = (value: string, at?: number) => {
    const address = value ? webAddress(value, location.origin) : '';
    warn(address === null);
    if (address === null) { field.current?.focus(); return; }
    type(address);
    if (at !== undefined) push({ ...history, index: at });
    else if (current !== address) {
      const urls = [...history.urls.slice(0, history.index + 1), address].slice(-50);
      push({ urls, index: urls.length - 1 });
    }
    update(n => n + 1);
    pending(!!address);
    show(false);
  };
  const previous = useRef(initial);
  useEffect(() => {
    if (initial && previous.current !== initial) go(initial);
    previous.current = initial;
  });
  useEffect(() => {
    if (!loading) return;
    const id = setTimeout(() => show(true), 7000);
    return () => clearTimeout(id);
  }, [loading, refresh]);
  const address = en ? 'Web address' : '网页地址';
  const title = en ? 'Page preview' : '网页预览';
  const back = en ? 'Previous address' : '上一个地址';
  const next = en ? 'Next address' : '下一个地址';
  return <section className="m-webpane" data-browser-pane="">
    <form onSubmit={e => { e.preventDefault(); go(draft.trim()); }}>
      {home && <button type="button" className="m-icon-button" title={en ? 'Home' : '主页'} aria-label={en ? 'Home' : '主页'}
        onClick={() => go(home)}><Icon name="home" /></button>}
      <input ref={field} autoFocus={!current} className="m-input" type="text" value={draft}
        inputMode="url" spellCheck={false} autoCapitalize="off" autoComplete="off" aria-label={address} aria-invalid={error}
        placeholder={en ? 'URL or localhost:3000' : '输入网址或 localhost:3000'}
        onChange={event => { type(event.target.value); warn(false); }}
        onKeyDown={event => { if (event.key === 'Escape') { type(current); warn(false); } }} />
      <Button type="submit" size="sm" disabled={!draft.trim()}>{en ? 'Go' : '打开'}</Button>
    </form>
    <div className="m-side-tools">
      <button type="button" className="m-icon-button" title={back} aria-label={back} disabled={history.index === 0}
        onClick={() => go(history.urls[history.index - 1]!, history.index - 1)}><Icon name="back" /></button>
      <button type="button" className="m-icon-button" title={next} aria-label={next} disabled={history.index >= history.urls.length - 1}
        onClick={() => go(history.urls[history.index + 1]!, history.index + 1)}><Icon name="right" /></button>
      <button type="button" className="m-icon-button" title={en ? 'Reload' : '刷新'} disabled={!current}
        onClick={() => go(current)}><Icon name="reload" /></button>
      <select className="m-select" data-browser-size="" value={size} onChange={e => { setSize(e.target.value as typeof size); scale(0); }} aria-label={en ? 'Viewport' : '预览尺寸'}>
        <option value="auto">{en ? 'Auto' : '跟随设备'}</option>
        <option value="desktop">{en ? 'Desktop · 1280' : '桌面 1280'}</option>
        <option value="fit">{en ? 'Panel width' : '实际栏宽'}</option>
        <option value="tablet">{en ? 'Tablet · 768' : '平板 768'}</option>
        <option value="mobile">{en ? 'Phone · 390' : '手机 390'}</option>
      </select>
      <Link className="m-icon-button" to={settingsPath} title={en ? 'Browser settings' : '浏览器设置'}><Icon name="settings"/></Link>
    </div>
    {error && <p role="alert" className="m-error">{en ? 'Use an HTTP or HTTPS address without credentials, outside this app.'
      : '请使用不含账号密码的 HTTP 或 HTTPS 网址，不能嵌套当前应用。'}</p>}
    {current ? <>
      <div className="m-webpane__viewport" aria-busy={loading} ref={viewport}>
        {bounds.w > 0 && <div className="m-webpane__frame" style={{ width:frame.frameWidth, height:frame.frameHeight }}>
          <iframe key={refresh} title={title} sandbox="allow-forms allow-scripts" referrerPolicy="no-referrer"
            src={current} style={{ width:frame.width, height:frame.height, transform:'scale(' + frame.scale + ')' }}
            onLoad={() => { pending(false); show(false); }}/>
        </div>}
      </div>
      <div className="m-webpane__status">
        <div><span data-preview-width="">{frame.width} px</span>
          {size !== 'fit' && <select value={zoom} aria-label={en ? 'Preview zoom' : '预览缩放'} data-browser-zoom=""
            onChange={e => scale(Number(e.target.value) as PreviewZoom)}>
            {zoomOptions.map(item => <option key={item} value={item}>{item ? Math.round(item * 100) + '%' :
              (en ? 'Fit ' : '适应 ') + Math.round(Math.min(1, bounds.w / frame.width) * 100) + '%'}</option>)}
          </select>}</div>
        {loading && <span role="status">{slow ? (en ? 'Still waiting…' : '仍在等待响应…') : (en ? 'Loading…' : '加载中…')}</span>}
        <a href={current} target="_blank" rel="noreferrer noopener">{en ? 'Open externally' : '用外部浏览器打开'} ↗</a>
      </div>
    </> : <div className="m-webpane__blank">
      <Icon name="globe" size={30} />
      <strong>{en ? 'Preview your project' : '预览项目网页'}</strong>
      <p>{en ? 'Enter a URL above. Local addresses open on this device.' : '输入正在运行的开发地址或网页链接。本地地址会在当前设备上打开。'}</p>
      <Link to={settingsPath}>{en ? 'Set a home page' : '设置主页'}</Link>
    </div>}
  </section>;
}
