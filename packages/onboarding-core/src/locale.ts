/** 向导与设置文案用的语言。界面支持简体中文与英文，文案全部外置（FR-I18N-01）。 */
export type Locale = 'zh' | 'en';

export interface Localized {
  readonly zh: string;
  readonly en: string;
}

export function pick(text: Localized, locale: Locale): string {
  return text[locale];
}

export function pickLocale(locale: string): Locale {
  return locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
