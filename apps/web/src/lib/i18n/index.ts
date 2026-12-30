/**
 * 极简 i18n（DP-15：不引 i18n 库）。每个功能目录自带一份 messages.ts，
 * 里面用 defineMessages 给出 zh-CN 与 en 两套文案；组件里用 useT() 取翻译函数。
 *
 * 相对路径 import 一律带扩展名。
 */
import { createContext, createElement, useContext, useMemo, type JSX, type ReactNode } from 'react';

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'zh-CN';

export type MessageDict = Readonly<Record<string, string>>;

export type MessageSet = {
  'zh-CN': MessageDict;
  en: MessageDict;
};

/** 两套文案的键必须一一对应。 */
export type MessagePair<M extends MessageDict = MessageDict> = {
  'zh-CN': M;
  en: M;
};

export type MessageVars = Readonly<Record<string, string | number>>;

/** 恒等函数：让类型检查保证两套文案的键一致，并把键名保留下来给调用方。 */
export function defineMessages<M extends MessageDict>(set: MessagePair<M>): MessagePair<M> {
  return set;
}

/** 把模板里的 `{name}` 换成变量值；没有对应变量的占位符原样保留。 */
export function formatMessage(template: string, vars?: MessageVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole: string, key: string) => (key in vars ? String(vars[key]) : whole));
}

export type Translate = (messages: MessageSet, key: string, vars?: MessageVars) => string;

/** 当前语言缺的键回落到另一种语言，再缺就显示键名本身，方便一眼看出漏翻。 */
export function createTranslate(locale: Locale): Translate {
  const fallback: Locale = locale === 'en' ? 'zh-CN' : 'en';
  return (messages, key, vars) => {
    const template = messages[locale][key] ?? messages[fallback][key] ?? key;
    return formatMessage(template, vars);
  };
}

function readInitialLocale(): Locale {
  if (typeof document === 'undefined') return DEFAULT_LOCALE;
  const lang = document.documentElement.lang;
  return (LOCALES as readonly string[]).includes(lang) ? (lang as Locale) : DEFAULT_LOCALE;
}

const initialLocale = readInitialLocale();

const I18nContext = createContext<{ locale: Locale; t: Translate }>({
  locale: initialLocale,
  t: createTranslate(initialLocale),
});

export function I18nProvider(props: { locale: Locale; children?: ReactNode }): JSX.Element {
  const value = useMemo(() => ({ locale: props.locale, t: createTranslate(props.locale) }), [props.locale]);
  return createElement(I18nContext.Provider, { value }, props.children);
}

export function useLocale(): Locale {
  return useContext(I18nContext).locale;
}

/** 用法：`const t = useT(); t(messages, 'title'); t(messages, 'waiting', { name })`。 */
export function useT(): Translate {
  return useContext(I18nContext).t;
}
