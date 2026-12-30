/** 只属于当前设备的显示和交互偏好。与主机授权、命令及账号配置分开。 */
const values = {
  chatFontSize: [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
  chatLineHeight: [1.4, 1.5, 1.65, 1.8, 2],
  chatFace: ['system', 'serif', 'mono'],
  chatWidth: ['compact', 'default', 'wide', 'full'],
  codeFontSize: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  codeWrap: [true, false],
  chatTimes: [true, false],
  groupTools: [true, false],
  sendKey: ['auto', 'enter', 'mod-enter'],
  followUp: ['steer', 'queue'],
  childOpen: ['split', 'page'],
  terminalFontSize: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
  terminalLineHeight: [1, 1.15, 1.25, 1.35, 1.5, 1.75],
  terminalCursor: ['block', 'bar', 'underline'],
  terminalBlink: [true, false],
  terminalFocus: [true, false],
  terminalTheme: ['auto', 'dark', 'light'],
  terminalScrollback: [500, 1000, 2500, 5000, 10000, 20000],
  findThreads: [true, false],
  findMode: ['fuzzy', 'literal'],
  findLimit: [5, 10, 20, 50, 100],
  browserSize: ['auto', 'desktop', 'fit', 'tablet', 'mobile'],
  browserLinks: ['external', 'side'],
  diffWrap: [true, false],
  diffTabSize: [2, 4, 8],
  diffMarkers: [true, false],
} as const;

export { values as choices };
export type Preferences = { [K in keyof typeof values]: typeof values[K][number] };
export const preferenceDefaults: Preferences = {
  chatFontSize: 15, chatLineHeight: 1.65, chatFace: 'system', chatWidth: 'default',
  codeFontSize: 13, codeWrap: false, chatTimes: false, groupTools: true, sendKey: 'auto', followUp: 'steer', childOpen: 'split',
  terminalFontSize: 13, terminalLineHeight: 1.35, terminalCursor: 'block', terminalBlink: true,
  terminalFocus: true, terminalTheme: 'auto', terminalScrollback: 5000,
  findThreads: true, findMode: 'fuzzy', findLimit: 20,
  browserSize: 'auto', browserLinks: 'external',
  diffWrap: true, diffTabSize: 4, diffMarkers: true,
};

export function readPreferences(input: Record<string, unknown>): Partial<Preferences> {
  const valid: Record<string, unknown> = {};
  for (const [key, allowed] of Object.entries(values)) {
    if ((allowed as readonly unknown[]).includes(input[key])) valid[key] = input[key];
  }
  return valid;
}

interface EnterEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  nativeEvent: { isComposing: boolean; keyCode: number };
}

/** 不改变终端指令的提交规则。触屏上单独的回车始终可以换行。 */
export function sendOnEnter(event: EnterEvent, pref: Preferences['sendKey'], touch: boolean, form = false) {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
  if (event.ctrlKey || event.metaKey) return true;
  return !touch && (pref === 'enter' || (pref === 'auto' && !form));
}

export const typefaces: Record<Preferences['chatFace'], string> = {
  system: 'var(--m-font-sans)', serif: 'Georgia, "Songti SC", "Noto Serif CJK SC", serif', mono: 'var(--m-font-mono)',
};

export function applyTypography(root: HTMLElement, settings: Preferences) {
  const style = root.style;
  style.setProperty('--chat-size', settings.chatFontSize + 'px');
  style.setProperty('--chat-leading', String(settings.chatLineHeight));
  style.setProperty('--chat-face', typefaces[settings.chatFace]);
  style.setProperty('--chat-limit', ({ compact: '640px', default: '760px', wide: '980px', full: '100%' })[settings.chatWidth]);
  style.setProperty('--code-size', settings.codeFontSize + 'px');
  root.dataset.codeWrap = String(settings.codeWrap);
}
