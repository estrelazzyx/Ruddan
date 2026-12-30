import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useLocale } from '../../../lib/i18n/index.ts';
import { slashKey, slashOptions, slashPosition, type SlashActions, type SlashOption } from './slash.ts';
import './SlashMenu.css';

export type { SlashAction } from './slash.ts';

interface Props {
  text: string;
  setText: (text: string) => void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  enabled: boolean;
  actions: SlashActions;
}

export function useSlashCommands({ text, setText, textarea, enabled, actions }: Props) {
  const en = useLocale() === 'en';
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [active, activate] = useState(false);
  const [composing, compose] = useState(false);
  const [cursor, highlight] = useState(0);
  const selectedKey = useRef('');
  const options = enabled && active && !composing ? slashOptions(text, actions, en) : [];
  const open = options.length > 0;
  const index = cursor < options.length ? cursor : 0;
  const begin = () => { activate(true); highlight(0); };
  const close = () => activate(false);

  useLayoutEffect(() => {
    const field = textarea.current;
    const menu = panel.current;
    if (!open || !field || !menu) return;
    const viewport = window.visualViewport;
    const place = () => {
      const box = slashPosition(field.getBoundingClientRect(), viewport ?? {
        offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight,
      });
      menu.toggleAttribute('data-compact', box.height < 98);
      Object.assign(menu.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px',
        maxHeight: box.height + 'px', transform: box.up ? 'translateY(-100%)' : 'none' });
    };
    const outside = (e: Event) => {
      if (e.target !== field && !menu.contains(e.target as Node)) close();
    };
    const scrolled = (e: Event) => { if (!menu.contains(e.target as Node)) place(); };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(field);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', scrolled, true);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', scrolled, true);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open, textarea]);

  useLayoutEffect(() => {
    if (!open) return;
    const option = panel.current?.querySelector<HTMLElement>('[aria-selected=true]');
    const list = option?.parentElement;
    if (!option || !list) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
    }
  }, [open, index, text, options.length]);

  const choose = (row: SlashOption) => {
    const field = textarea.current;
    if (!open || !field || field.disabled || field.value !== text) return;
    close();
    setText(row.value);
    if (row.action) row.action();
    else {
      field.focus({ preventScroll: true });
      // 受控输入更新会把光标置于末尾。异步重设选区会覆盖用户随后的全选或点击。
    }
  };

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    // 让输入法自行提交候选字，同时让外层发送快捷键跳过这次按键。
    if (composing || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
    if (e.repeat && selectedKey.current === e.key) { e.preventDefault(); return true; }
    selectedKey.current = '';
    if (!open) return false;
    // 菜单打开时不能把字面指令交给发送快捷键。Shift+Enter 保留原生换行。
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.altKey)) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
    const key = slashKey(e.key, options.length, index);
    if (key === null) return false;
    e.preventDefault();
    e.stopPropagation();
    if (key === 'close') close();
    else if (key === 'choose') {
      selectedKey.current = e.key;
      choose(options[index]!);
    } else highlight(key);
    return true;
  }

  const label = en ? 'Commands' : '指令';
  const inputProps = {
    onFocus: begin,
    onInput: begin,
    onCompositionStart: () => compose(true),
    onCompositionEnd: () => { compose(false); begin(); },
    ...(open ? {
      'aria-autocomplete': 'list' as const,
      'aria-controls': id,
      'aria-activedescendant': id + '-' + index,
    } : {}),
  };
  let menu: ReactNode = null;
  if (open && textarea.current) {
    // 模态新建窗口属于浏览器顶层，菜单也放进该对话框，避开表单滚动容器的裁切。
    const owner = textarea.current.closest('dialog[open]') ?? document.body;
    menu = createPortal(<div ref={panel} className="m-slash" data-slash-menu=""
      onMouseDown={e => e.preventDefault()}>
      <div className="m-slash__head">
        <strong>{label}</strong>
        <span>{en ? '↑↓ Select · Enter' : '↑↓ 选择 · 回车确认'}</span>
        <button type="button" tabIndex={-1} aria-label={en ? 'Close commands' : '关闭指令'} onClick={close}>×</button>
      </div>
      <div id={id} role="listbox" aria-label={label}>
        {options.map((row, i) => <button key={row.key} id={id + '-' + i} type="button" tabIndex={-1} role="option"
          aria-selected={i === index} data-slash-command={row.key} data-slash-template={row.template || undefined}
          onClick={() => choose(row)}>
          <code>/{row.key}</code><span>{row.title}</span>
          {row.template && <small>{en ? 'Template' : '模板'}</small>}
        </button>)}
      </div>
    </div>, owner);
  }
  return { menu, open, inputProps, onKeyDown };
}
