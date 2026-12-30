import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type Glyph } from '../../../app/shell/Icon.tsx';
import { useDockLayout } from '../../../app/shell/dock-layout.ts';
import { useLocale, useT } from '../../../lib/i18n/index.ts';
import { dockDefault, dockPreference, dockSize } from '../workspace/dock-size.ts';
import { detailMessages } from './messages.ts';
import './TerminalDock.css';

// 每种工具单独记宽度，绝不保存网页地址、文件名或终端内容。
function readSize(name: string, fallback: number) {
  try {
    const n = Number(localStorage.getItem(name));
    if (Number.isFinite(n) && n >= 24 && n <= 75) return n;
  } catch { /* 禁用存储时使用默认宽度。 */ }
  return fallback;
}

export default function TerminalDock({ agent, label, close, children, tool }: {
  agent: boolean; label: string; close: () => void; children: ReactNode;
  tool?: { icon: Glyph; tool: string; purpose?: string };
}) {
  useDockLayout(true);
  const en = useLocale() === 'en';
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const name = tool?.tool ?? 'agent';
  const [expanded, expand] = useState(false);
  const [space, setSpace] = useState({w:0,h:0});
  const stacked = space.w > 0 && space.w < 600;
  const key = dockPreference(name, stacked);
  const preferred = stacked ? 52 : dockDefault[name] ?? 48;
  const [width, setWidth] = useState(() => readSize(key, preferred));
  const {min, max, actual} = dockSize(space.w, space.h, width);
  useLayoutEffect(() => setWidth(readSize(key, preferred)), [key, preferred]);
  useLayoutEffect(() => {
    const layout = ref.current!.parentElement!;
    const measure = () => setSpace({ w:layout.clientWidth, h:layout.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const layout = ref.current!.parentElement!;
    layout.style.setProperty('--terminal-width', actual + '%');
    layout.dataset.dockLayout = stacked ? 'stacked' : 'split';
    if (expanded) layout.dataset.dockExpanded = '';
    return () => {
      layout.style.removeProperty('--terminal-width');
      delete layout.dataset.dockLayout;
      delete layout.dataset.dockExpanded;
    };
  }, [actual, stacked, expanded]);

  const save = (value: number) => {
    setWidth(value);
    try { localStorage.setItem(key, String(value)); } catch { /* 只在当前视图有效。 */ }
  };
  const terminal = agent || name === 'user';
  const resize = stacked ? (en ? 'Resize height' : '调整窗格高度') : terminal
    ? (en ? 'Resize terminal' : '调整终端宽度') : (en ? 'Resize panel' : '调整侧栏宽度');
  const hide = terminal ? t(detailMessages, 'hideTerminal') : (en ? 'Close panel' : '关闭侧栏');
  const zoom = expanded ? (en ? 'Show chat and panel' : '恢复分栏') : (en ? 'Maximize panel' : '最大化窗格');
  return <aside className="m-terminal-dock" aria-label={label} ref={ref}
    data-workspace-panel={name} data-terminal-dock={terminal ? '' : undefined}>
    {!expanded && <div role="separator" aria-label={resize} aria-orientation={stacked ? 'horizontal' : 'vertical'} tabIndex={0}
      aria-valuenow={actual} aria-valuemin={min} aria-valuemax={max} aria-valuetext={actual+'%'}
      className="m-terminal-dock__split"
      title={en ? 'Drag to resize · Double-click to reset' : '拖动调整大小，双击重置'}
      onDoubleClick={() => save(preferred)}
      onKeyDown={event => {
        const step = event.shiftKey ? 8 : 2;
        const next = event.key === (stacked ? 'ArrowUp' : 'ArrowLeft') ? actual + step :
          event.key === (stacked ? 'ArrowDown' : 'ArrowRight') ? actual - step :
          event.key === 'Home' ? min : event.key === 'End' ? max : null;
        if (next !== null) { event.preventDefault(); save(Math.min(max, Math.max(min, next))); }
      }}
      onPointerDown={event => {
        if (event.button === 0 && event.isPrimary) event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const box = ref.current!.parentElement!.getBoundingClientRect();
        const next = stacked ? (box.bottom - event.clientY) / box.height : (box.right - event.clientX) / box.width;
        setWidth(Math.min(max, Math.max(min, Math.round(100 * next))));
      }}
      onLostPointerCapture={() => save(width)} />}
    <div className="m-terminal-dock__header" onDoubleClick={event => {
      if (!(event.target as HTMLElement).closest('button')) expand(!expanded);
    }}>
      <Icon name={tool?.icon ?? 'terminal'} size={15} />
      <h2 title={label}>{!terminal ? <>{label}
        {tool?.purpose && <small>{tool.purpose}</small>}
      </> : agent
        ? (en ? 'Agent terminal' : '智能体终端') : (en ? 'Workspace terminal' : '工作区终端')}</h2>
      <button type="button" className="m-icon-button" title={zoom} aria-label={zoom} aria-pressed={expanded}
        data-expand-panel="" onClick={() => expand(!expanded)}>
        <Icon name={expanded ? 'shrinkPanel' : 'expandPanel'} size={16} />
        {expanded && <span>{en ? 'Restore split' : '恢复分栏'}</span>}
      </button>
      <button type="button" className="m-icon-button" onClick={close} title={hide} aria-label={hide} data-close-panel="" data-hide-terminal={terminal ? '' : undefined}>
        <Icon name="close" size={16} />
      </button>
    </div>
    <div className="m-terminal-dock__body">{children}</div>
  </aside>;
}
