import { useDeviceSettings } from '../../../lib/deviceSettings.ts';
import { useLocale } from '../../../lib/i18n/index.ts';
import { preferenceDefaults } from '../../../lib/preferences.ts';
import { GitPreferences } from '../git/GitPreferences.tsx';
import { ThemePreferences } from '../DeviceGroup.tsx';
import { Option, PreferencesGroup, Reset } from './controls.tsx';

export function ReadingPreferences() {
  const en = useLocale() === 'en';
  const { chatFontSize, chatLineHeight, chatFace, chatWidth, codeFontSize,
    chatTimes, codeWrap, groupTools } = preferenceDefaults;
  return <PreferencesGroup name="appearance" title={en ? 'Appearance' : '外观'}>
    <ThemePreferences />
    <h3>{en ? 'Chat & typography' : '聊天排版'}</h3>
    <div className="m-prefs__sample m-prefs__sample--text" aria-label={en ? 'Preview' : '阅读预览'}>
      {en ? 'The changes are ready to review.' : '改动已完成，可以开始审查。'}
      <pre><code>{'const ready = checks.every(test => test.passed);'}</code></pre>
    </div>
    <Option name="chatFace" label={en ? 'Message font' : '消息字体'}
      labels={en ? ['System', 'Serif', 'Monospace'] : ['跟随系统', '衬线字体', '等宽字体']} />
    <Option name="chatFontSize" label={en ? 'Message text size' : '消息字号'} unit=" px" />
    <Option name="chatLineHeight" label={en ? 'Line height' : '消息行高'} unit=" ×" />
    <Option name="chatWidth" label={en ? 'Chat width' : '对话宽度'}
      labels={en ? ['Narrow', 'Standard', 'Wide', 'Full width'] : ['紧凑', '标准', '宽松', '铺满']} />
    <Option name="chatTimes" label={en ? 'Show message times' : '显示消息时间'} />
    <Option name="groupTools" label={en ? 'Group completed tool calls' : '合并显示连续完成的工具调用'} />
    <h3>{en ? 'Code' : '代码显示'}</h3>
    <Option name="codeFontSize" label={en ? 'Code size' : '代码字号'} unit=" px"
      hint={en ? 'Used for code in replies and diffs.' : '用于回复中的代码和文件差异。'} />
    <Option name="codeWrap" label={en ? 'Wrap long lines in code blocks' : '代码块长行自动换行'} />
    <Reset values={{ chatFontSize, chatLineHeight, chatFace, chatWidth, codeFontSize, chatTimes, codeWrap, groupTools }} />
  </PreferencesGroup>;
}

export function TerminalPreferences() {
  const en = useLocale() === 'en';
  const prefs = useDeviceSettings();
  const { terminalFontSize, terminalLineHeight, terminalTheme, terminalBlink,
    terminalCursor, terminalScrollback, terminalFocus } = preferenceDefaults;
  return <PreferencesGroup name="terminal" title={en ? 'Terminal' : '终端'}
    hint={en ? 'These settings apply to workspace and agent terminals on this device. No shell is launched here.'
      : '适用于本设备的工作区终端和智能体终端。下方是显示预览，不会执行命令。'}>
    <div className="m-prefs__sample m-prefs__sample--terminal" data-tone={prefs.terminalTheme}
      style={{ fontSize: prefs.terminalFontSize, lineHeight: prefs.terminalLineHeight }} aria-hidden="true">
      <div><b>❯</b> git status --short</div>
      <div> M src/index.ts</div>
      <div><b>❯</b> <i data-cursor={prefs.terminalCursor} data-blink={prefs.terminalBlink} /></div>
    </div>
    <Option name="terminalFontSize" label={en ? 'Terminal font size' : '终端字号'} unit=" px" />
    <Option name="terminalLineHeight" label={en ? 'Line height' : '终端行高'} unit=" ×" />
    <Option name="terminalTheme" label={en ? 'Terminal colors' : '终端配色'}
      labels={en ? ['Match app', 'Dark', 'Light'] : ['跟随应用', '深色', '浅色']} />
    <Option name="terminalCursor" label={en ? 'Cursor style' : '光标形状'}
      labels={en ? ['Block', 'Bar', 'Underline'] : ['方块', '竖线', '下划线']} />
    <Option name="terminalBlink" label={en ? 'Blink cursor' : '光标闪烁'} />
    <Option name="terminalScrollback" label={en ? 'Scrollback' : '可回看的行数'} unit={en ? ' lines' : ' 行'}
      hint={en ? 'Limits the local display buffer. Reducing it discards older lines in this view.' : '只调整本机显示缓冲，调小后会丢弃当前视图中超出上限的旧行。'} />
    <Option name="terminalFocus" label={en ? 'Focus the workspace shell when opened' : '打开工作区终端时自动聚焦'} />
    <Reset values={{ terminalFontSize, terminalLineHeight, terminalTheme, terminalBlink,
      terminalCursor, terminalScrollback, terminalFocus }} />
  </PreferencesGroup>;
}

export function DiffPreferences() {
  const en = useLocale() === 'en';
  const { diffTabSize, diffMarkers, diffWrap } = preferenceDefaults;
  const prefs = useDeviceSettings();
  const marker = prefs.diffMarkers;
  return <PreferencesGroup name="diff" title={en ? 'Diffs & PRs' : '差异与 PR'}>
    <div className="m-prefs__sample m-prefs__sample--diff" data-split={prefs.diffLayout === 'split'} aria-hidden="true">
      <span>{marker && '− '}const limit = 5;</span><span>{marker && '+ '}const limit = 8;</span>
    </div>
    <Option name="diffLayout" label={en ? 'Default layout' : '默认对比方式'}
      labels={en ? ['Unified', 'Side by side'] : ['行内对比', '左右分栏']}
      hint={en ? 'Narrow screens use unified view and remember your desktop choice.' : '窄屏自动使用行内对比，回到宽屏仍用所选布局。'} />
    <Option name="diffWrap" label={en ? 'Wrap long lines' : '差异长行自动换行'} />
    <Option name="diffMarkers" label={en ? 'Show + and − signs' : '显示增删符号'} />
    <Option name="diffTabSize" label={en ? 'Tab width' : '制表符宽度'} unit={en ? ' spaces' : ' 个空格'} />
    <Reset values={{ diffTabSize, diffMarkers, diffWrap, diffLayout: 'unified' }} />
    <GitPreferences />
  </PreferencesGroup>;
}
