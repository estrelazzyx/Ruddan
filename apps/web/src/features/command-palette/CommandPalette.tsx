/**
 * 命令面板（FR-OPS-03、FR-I18N-02）：焦点留在输入框，aria-activedescendant 指向当前选项。
 */
import { useEffect, useId, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { Dialog, Input } from '@marina/ui';
import { Icon, type Glyph } from '../../app/shell/Icon.tsx';
import { useLocale, useT } from '../../lib/i18n/index.ts';
import { useDeviceSettings } from '../../lib/deviceSettings.ts';
import { useCommands, type Command } from './commands.ts';
import { activeIndex, moveIndex, paletteAction, visibleCommands } from './keyboard.ts';
import { paletteMessages } from './messages.ts';
import { rankByQuery } from './rank.ts';
import './command-palette.css';

const apple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function hint(command: Command, en: boolean): [Glyph, string] {
  if (command.id.startsWith('workspace:')) return ['chat', en ? 'In chat' : '对话内'];
  if (command.group === 'thread') return ['chat', en ? 'Thread' : '线程'];
  if (command.group === 'appearance') return ['monitor', en ? 'Appearance' : '外观与语言'];
  if (command.id.startsWith('settings:') || command.id.startsWith('go:/settings/')) return ['settings', en ? 'Settings' : '设置'];
  if (command.id.startsWith('diagnostics:')) return ['chart', en ? 'Diagnostics' : '用量与诊断'];
  if (command.id === 'new-thread') return ['compose', en ? 'New' : '新建'];
  if (command.id === 'model') return ['sliders', en ? 'Model' : '模型'];
  return ['right', en ? 'Page' : '页面'];
}

export function CommandPalette(props: { open: boolean; onClose: () => void }): JSX.Element {
  const t = useT();
  const commands = useCommands(props.open);
  const en = useLocale() === 'en';
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const imeEscape = useRef(false);
  const listId = useId();
  const optionPrefix = useId();
  const helpId = useId();
  const { findMode, findLimit } = useDeviceSettings();
  const results = useMemo(() => visibleCommands(rankByQuery(commands, query, findMode), findLimit),
    [commands, query, findMode, findLimit]);
  const active = activeIndex(results, selected);
  const chosen = results[active];

  useEffect(() => {
    if (!props.open) return;
    setQuery('');
    setSelected(null);
    composing.current = false;
    imeEscape.current = false;
    // 原生 dialog 的 Escape 通过 cancel 关闭。输入法使用 Escape 时只撤销候选词。
    const dialog = input.current?.closest('dialog');
    const cancel = (event: Event) => {
      if (composing.current || imeEscape.current) event.preventDefault();
    };
    dialog?.addEventListener('cancel', cancel);
    const id = requestAnimationFrame(() => input.current?.focus());
    return () => {
      cancelAnimationFrame(id);
      dialog?.removeEventListener('cancel', cancel);
    };
  }, [props.open]);

  // 异步结果插入时保留手动选择的命令。它离开结果集后回到第一项。
  useEffect(() => {
    if (selected !== null && selected !== chosen?.id) setSelected(null);
  }, [selected, chosen?.id]);
  useEffect(() => {
    if (props.open && active >= 0) document.getElementById(`${optionPrefix}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, chosen?.id, props.open, optionPrefix, query]);

  const run = (command: Command | undefined): void => {
    if (!command || composing.current) return;
    props.onClose();
    command.run();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const action = paletteAction(event.nativeEvent, composing.current, event.currentTarget.value, apple);
    imeEscape.current = action === 'ime' && (event.key === 'Escape' || event.code === 'Escape');
    if (action === 'ime') {
      // 候选框自己处理原生按键，避免冒泡触发应用全局快捷键。
      event.stopPropagation();
      return;
    }
    if (!action) return;
    event.preventDefault();
    if (action === 'run') run(chosen);
    else if (action !== 'ignore') setSelected(results[moveIndex(active, results.length, action)]?.id ?? null);
  };

  return (
    <Dialog open={props.open} onClose={props.onClose} className="m-palette" title={t(paletteMessages, 'title')}>
      <div className="m-palette__search">
      <Icon name="search" size={18} />
      <Input
        ref={input}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        aria-label={t(paletteMessages, 'search')}
        aria-autocomplete="list"
        aria-expanded={props.open && results.length > 0}
        aria-controls={listId}
        aria-describedby={helpId}
        aria-activedescendant={chosen ? `${optionPrefix}-${active}` : undefined}
        placeholder={t(paletteMessages, 'placeholder')}
        value={query}
        onChange={event => { setQuery(event.target.value); setSelected(null); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={onKeyDown}
        onKeyUp={() => { imeEscape.current = false; }}
      />
      <button type="button" className="m-icon-button" title={en ? 'Close' : '关闭'} aria-label={en ? 'Close' : '关闭'}
        onClick={props.onClose}><Icon name="close" size={17} /></button>
      </div>
      <ul id={listId} role="listbox" aria-label={t(paletteMessages, 'results')} className="m-palette__list">
        {results.map((command, index) => {
          const [glyph, category] = hint(command, en);
          return (
          <li
            key={command.id}
            data-command={command.id}
            id={`${optionPrefix}-${index}`}
            role="option"
            aria-selected={index === active}
            className={index === active ? 'm-palette__option is-active' : 'm-palette__option'}
            onMouseMove={() => { if (!composing.current) setSelected(command.id); }}
            onMouseDown={event => event.preventDefault()}
            onClick={() => run(command)}
          >
            <Icon name={glyph} size={16} />
            <span className="m-palette__label">{command.label}</span>
            <span className="m-palette__detail">{command.detail?.trim() || category}</span>
            {command.current ? <span className="m-palette__current">{t(paletteMessages, 'current')}</span> : null}
          </li>
          );
        })}
      </ul>
      {results.length === 0 ? <p role="status" className="m-palette__empty">{t(paletteMessages, 'empty')}</p> : null}
      <p className="m-palette__help" id={helpId}>{t(paletteMessages, query ? 'help' : 'helpEmpty')}</p>
    </Dialog>
  );
}
