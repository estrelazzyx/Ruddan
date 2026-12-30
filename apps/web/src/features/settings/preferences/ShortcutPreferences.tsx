import { useState } from 'react';
import { useLocale } from '../../../lib/i18n/index.ts';
import { Link } from '../../../lib/router.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { chord, defaultKeys, keyActions, saveKeys, shortcutLabel, useKeyMap, type KeyAction } from '../../../lib/keybindings.ts';
import { PreferencesGroup } from './controls.tsx';
import { shortcutNames as names } from './key-labels.ts';

export function ShortcutPreferences() {
  const en = useLocale() === 'en';
  const label = (a: KeyAction) => names[a][en ? 1 : 0];
  const keys = useKeyMap();
  const [editing, record] = useState<KeyAction>();
  const [error, setError] = useState('');
  const device = useDeviceSettings();
  const save = (action?: KeyAction, key?: string) => {
    const issue = saveKeys(action, key);
    if (issue === 'reserved') return setError(en ? 'Reserved shortcut. Choose another.' : '这是保留快捷键，请换一个组合。');
    if (issue && issue !== 'memory') return setError(en ? 'Already assigned to ' + label(issue) : '已被“' + label(issue) + '”使用。');
    setError(issue === 'memory' ? (en ? 'Only saved in this tab.' : '仅保存在当前标签页。') : '');
    record(undefined);
  };
  const stop = () => { record(undefined); setError(''); };
  return <PreferencesGroup name="keys" title={en ? 'Keyboard shortcuts' : '键盘快捷键'}
    hint={en ? 'Select a shortcut, then press a combination with ⌘ or Ctrl. Escape cancels. System shortcuts may take precedence.'
      : '点按键位后，按下含 ⌘ 或 Ctrl 的组合键。按 Esc 取消。部分按键会由系统优先处理。'}>
    <div className="m-prefs__keys">
      <Link to="/settings?section=shortcut" className="m-key-line">{en ? 'Command palette' : '命令面板'}
        <kbd>{device.paletteShortcut ? shortcutLabel('mod+k') : en ? 'Off' : '已关闭'}</kbd></Link>
      <Link to="/settings?panel=chat&setting=sendKey" className="m-key-line">{en ? 'Send message' : '发送消息'}
        <kbd>{device.sendKey === 'mod-enter' ? shortcutLabel('mod+Enter') : device.sendKey === 'enter' ? 'Enter' : en ? 'Auto' : '自动'}</kbd></Link>
      {keyActions.map(action => {
        const active = action === editing;
        const binding = keys[action];
        const title = label(action);
        const clear = en ? 'Clear' : '清除';
        return <div className="m-key-line" key={action} data-setting={'key-' + action}>
          <span>{title}</span>
          <button type="button" className="m-key-bind" data-recording-key={active || undefined}
            aria-label={title + ' ' + (en ? 'Change shortcut' : '修改快捷键')} aria-pressed={active}
            onClick={() => { setError(''); record(active ? undefined : action); }}
            onBlur={() => { if (active) stop(); }}
            onKeyDown={e => {
              if (!active || e.key === 'Tab') return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') return stop();
              if (e.repeat || e.nativeEvent.isComposing || /^(Control|Meta|Alt|Shift)$/.test(e.key)) return;
              if (e.key === 'Backspace' || e.key === 'Delete') return save(action, '');
              const combo = chord(e.nativeEvent);
              if (!combo) return setError(en ? 'Use ⌘ or Ctrl with a letter, digit or punctuation.' : '请按 ⌘ 或 Ctrl 加字母、数字或标点。');
              save(action, combo);
            }}>
            {active ? (en ? 'Press keys…' : '请按键…') : binding ? shortcutLabel(binding) : en ? 'Unassigned' : '未设置'}
          </button>
          <button type="button" className="m-action-link" disabled={!binding} aria-label={clear + ' ' + title}
            onClick={() => save(action, '')}>{clear}</button>
          {active && error && <small role="alert">{error}</small>}
        </div>;
      })}
    </div>
    {!editing && error && <small role="status">{error}</small>}
    <button type="button" className="m-action-link m-prefs__reset" disabled={keyActions.every(k => keys[k] === defaultKeys[k])}
      onClick={() => save()}>{en ? 'Restore shortcut defaults' : '恢复默认快捷键'}</button>
  </PreferencesGroup>;
}
