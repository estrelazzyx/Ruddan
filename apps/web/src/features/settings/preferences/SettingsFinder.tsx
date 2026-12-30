import { createContext, useContext, useEffect, useMemo, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useLocale } from '../../../lib/i18n/index.ts';
import { navigate, useLocation } from '../../../lib/router.ts';
import { settingsSearchActive } from '../../../lib/section-focus.ts';
import { shortcutLabel, useKeyMap } from '../../../lib/keybindings.ts';
import { Icon } from '../../../app/shell/Icon.tsx';
import { findSettings, type SearchTarget } from './indexing.ts';

// Reopening a result must also locate it if its section was collapsed since the last visit.
// Keep repeated searches out of browser history and preserve unsaved forms.
export const RepeatSearch = createContext(0);
export function useSettingRequest() {
  const { query } = useLocation();
  const repeat = useContext(RepeatSearch);
  return useMemo(() => ({ query, repeat }), [query, repeat]);
}

function useSettingFocus(choices: SearchTarget[], ready: boolean) {
  const { query, repeat } = useSettingRequest();
  const panel = query.get('panel');
  const key = query.get('setting');
  const valid = !!panel && choices.some(hit => hit.to === '/settings?panel=' + panel + (key ? '&setting=' + key : ''));
  useEffect(() => {
    if (!valid || !panel || (!key && !repeat)) return;
    const host = document.getElementById('panel-' + panel);
    if (!host) return;
    let anchor: HTMLElement | undefined;
    const jump = () => {
      if (settingsSearchActive()) return true;
      if (host.hidden || !host.isConnected || document.querySelector('dialog[open]')) return false;
      const row = key
        ? [...host.querySelectorAll<HTMLElement>('[data-setting]')].find(el => el.dataset.setting === key)
        : host.querySelector<HTMLElement>('h2');
      if (!row || !row.getClientRects().length) return false;
      const controls = 'select:enabled, input:enabled, textarea:enabled, button:enabled, a[href], summary';
      const input = row.matches(controls) ? row : key ? row.querySelector<HTMLElement>(controls) : null;
      anchor = row;
      if (key) anchor.dataset.located = '';
      if (!input) row.tabIndex = -1;
      (input ?? row).focus({ preventScroll: true });
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      return true;
    };
    const observer = new MutationObserver(() => { if (jump()) observer.disconnect(); });
    const frame = requestAnimationFrame(() => {
      if (!jump()) observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
    });
    const timeout = setTimeout(() => observer.disconnect(), 5000);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      observer.disconnect();
      if (anchor) delete anchor.dataset.located;
    };
  }, [panel, key, valid, ready, repeat]);
}

export function SettingsFinder({ entries, ready, onRepeat }: { entries: SearchTarget[]; ready: boolean; onRepeat: () => void }) {
  const en = useLocale() === 'en';
  const { query } = useLocation();
  const shortcut = useKeyMap().settings;
  const ref = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [selected, select] = useState(0);
  const [focused, focus] = useState(false);
  const options = findSettings(entries, text);
  const active = Math.min(selected, options.length - 1);
  const show = focused && !!text.trim();
  const id = useId();
  useSettingFocus(entries, ready);
  useEffect(() => {
    if (query.get('search') === '1') {
      ref.current?.focus();
      navigate('/settings', { replace: true });
    }
  }, [query]);
  useEffect(() => {
    if (show && active >= 0) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, show]);
  const change = (q: string) => { setText(q); select(0); };
  const open = (item: SearchTarget) => {
    change('');
    ref.current?.blur();
    if (location.hash === '#' + item.to) onRepeat();
    else navigate(item.to);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); if (text) change(''); else ref.current?.blur(); return; }
    if (!show || !options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      select((active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat && options[active]) open(options[active]);
    }
  };
  const title = en ? 'Search settings' : '搜索设置';
  return <div className="m-settings-find" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) focus(false);
  }}>
    <div className="m-settings-find__box">
      <Icon name="search" size={16} />
      <input ref={ref} type="text" data-find-settings="" placeholder={title} aria-label={title}
        autoComplete="off" autoCapitalize="off" spellCheck={false} role="combobox" aria-expanded={show}
        aria-controls={show ? id : undefined} aria-autocomplete="list"
        aria-activedescendant={show && active >= 0 ? id + active : undefined}
        value={text} onFocus={() => focus(true)} onChange={event => change(event.target.value)} onKeyDown={onKeyDown} />
      {text ? <button type="button" aria-label={en ? 'Clear search' : '清除搜索'} onClick={() => { change(''); ref.current?.focus(); }}>
        <Icon name="close" size={15} /></button> : shortcut && <kbd>{shortcutLabel(shortcut)}</kbd>}
    </div>
    {show && <div className="m-settings-find__list" ref={list} role="listbox" id={id} aria-label={title}>
      {options.map((item, i) => <button type="button" key={item.to} id={id + i} role="option"
        aria-selected={i === active} data-go-setting={item.to} tabIndex={-1}
        onMouseDown={e => e.preventDefault()} onClick={() => open(item)}>
        <span>{item.label}</span><small>{item.label !== item.name ? item.name : en ? 'Section' : '分区'}</small>
      </button>)}
      {!options.length && <p role="status">{en ? 'No matching settings. Try “font” or “model”.' : '未找到设置，试试“字号”或“模型”。'}</p>}
    </div>}
  </div>;
}
