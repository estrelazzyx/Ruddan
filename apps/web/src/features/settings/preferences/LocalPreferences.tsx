import { useState } from 'react';
import { Button, Input } from '@marina/ui';
import { useLocale } from '../../../lib/i18n/index.ts';
import { browserHome, homeAddress, saveBrowserHome } from '../../../lib/browser-address.ts';
import { preferenceDefaults } from '../../../lib/preferences.ts';
import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { Option, PreferencesGroup, Reset } from './controls.tsx';

export function QuickPreferences() {
  const en = useLocale() === 'en';
  const { findThreads, findMode, findLimit } = preferenceDefaults;
  const shortcut = useDeviceSettings().paletteShortcut;
  return <PreferencesGroup name="find" title={en ? 'Quick find' : '快找'}
    hint={en ? 'Use the search button to find commands, settings and chats.' : '用搜索按钮快速打开对话、执行命令或前往设置。'}>
    <Option name="findThreads" label={en ? 'Include conversations' : '搜索对话'}
      hint={en ? 'Search available titles, projects and agents.' : '按有权访问的对话标题、项目和智能体查找。'} />
    <Option name="findMode" label={en ? 'Match mode' : '匹配方式'}
      labels={en ? ['Fuzzy', 'Contains exact text'] : ['模糊匹配', '包含完整关键词']} />
    <Option name="findLimit" label={en ? 'Maximum conversation results' : '最多显示的对话数'} />
    <button type="button" className="m-action-link m-prefs__reset" onClick={() =>
      document.querySelector<HTMLButtonElement>('.m-app__palette')?.click()}>
      {en ? 'Try quick find' : '试用快找'}{shortcut && '  ·  Ctrl / ⌘ K'}
    </button>
    <Reset values={{ findThreads, findMode, findLimit }} />
  </PreferencesGroup>;
}

export function BrowserPreferences() {
  const en = useLocale() === 'en';
  const [stored, saved] = useState(browserHome);
  const [text, type] = useState(stored);
  const [feedback, update] = useState<'invalid' | 'saved' | 'memory'>();
  const commit = (input: string) => {
    const address = input.trim() ? homeAddress(input, location.origin) : '';
    if (address === null) return update('invalid');
    update(saveBrowserHome(address) ? 'saved' : 'memory');
    type(address);
    saved(address);
  };
  return <PreferencesGroup name="browser" title={en ? 'Browser' : '浏览器'}
    hint={en ? 'The side browser runs on this device. A localhost URL points to this device, even in a remote chat.'
      : '侧边浏览器在当前设备上打开网页。远程对话里的 localhost 也指向手上这台设备。'}>
    <form className="m-prefs__home" data-setting="browserHome" onSubmit={event => { event.preventDefault(); commit(text); }}>
      <label htmlFor="browser-home">{en ? 'Home page' : '浏览器主页'}</label>
      <div>
        <Input id="browser-home" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false}
          placeholder="http://localhost:3000" value={text} aria-invalid={feedback === 'invalid'}
          onChange={event => { type(event.target.value); update(undefined); }} />
        <Button type="submit" disabled={text === stored}>{en ? 'Save' : '保存'}</Button>
        {(stored || text) && <Button type="button" onClick={() => commit('')}>{en ? 'Clear' : '清除'}</Button>}
      </div>
      {feedback === 'invalid' ? <p role="alert" className="m-error">{en
        ? 'Enter a different HTTP or HTTPS site without credentials, query or fragment.'
        : '请输入其他 HTTP 或 HTTPS 站点地址，去掉账号、查询参数和锚点。'}</p> :
        <p className="m-form__hint" role="status">{feedback === 'memory' ? (en ? 'Only saved in this tab.' : '仅在当前标签页生效。')
          : feedback === 'saved' ? (en ? 'Saved on this device.' : '已保存到本设备。')
          : (en ? 'Loaded only when you open the browser. Leave blank to start with an empty tab.'
            : '仅在你打开浏览器时加载。留空会打开空白页。')}</p>}
    </form>
    <Option name="browserLinks" label={en ? 'Open web links in chats' : '聊天中的网页链接'}
      labels={en ? ['External browser', 'Side browser'] : ['外部浏览器', '侧边浏览器']} />
    <Option name="browserSize" label={en ? 'Preview size' : '预览尺寸'}
      labels={en ? ['Auto · match device', 'Desktop · 1280 px', 'Fit panel', 'Tablet · 768 px', 'Phone · 390 px']
        : ['自动 · 跟随设备', '桌面 · 1280 px', '使用实际栏宽', '平板 · 768 px', '手机 · 390 px']} />
    <p className="m-form__hint">{en ? 'Sites that block embedding can be opened in a separate window.' : '不允许内嵌的网页可在外部浏览器打开。'}</p>
  </PreferencesGroup>;
}
