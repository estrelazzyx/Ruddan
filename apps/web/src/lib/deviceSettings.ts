/**
 * 设备级设置（FR-OPS-01）：界面、快捷键与本页系统提醒只属于这台设备，换一台设备是另一份。
 * 服务端不保存、也不同步这一份（契约的 DeviceSettings），所以存在浏览器的本地存储里；
 * 环境级的设置走 settings.get / settings.update，不在这里。
 *
 * 相对路径 import 一律带扩展名。
 */
import { useSyncExternalStore } from 'react';
import type { DeviceSettings as DeviceBase } from './transport.ts';
import { preferenceDefaults, readPreferences, type Preferences } from './preferences.ts';

export type DeviceSettings = DeviceBase & Preferences;

const KEY = 'marina.device.v1';

export function defaultDeviceSettings(): DeviceSettings {
  const zh = typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh');
  return {
    ...preferenceDefaults,
    locale: zh ? 'zh-CN' : 'en', theme: 'system', diffLayout: 'unified', colorBlindFriendly: false,
    paletteShortcut: true, pageNotifications: 'follow', pageQuietHours: { enabled: false, start: '22:00', end: '08:00' },
  };
}

const LOCALES: readonly string[] = ['zh-CN', 'en'];
const THEMES: readonly string[] = ['system', 'light', 'dark'];
const LAYOUTS: readonly string[] = ['unified', 'split'];
const clock = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** 只认形状正确的值；存坏了的、旧版本留下的键一律忽略，回落到默认值。 */
function sanitise(value: unknown): Partial<DeviceSettings> {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  const alerts = record.pageNotifications;
  const hours = record.pageQuietHours as Record<string, unknown> | undefined;
  return {
    ...readPreferences(record),
    ...(LOCALES.includes(record.locale as string) ? { locale: record.locale as DeviceSettings['locale'] } : {}),
    ...(THEMES.includes(record.theme as string) ? { theme: record.theme as DeviceSettings['theme'] } : {}),
    ...(LAYOUTS.includes(record.diffLayout as string) ? { diffLayout: record.diffLayout as DeviceSettings['diffLayout'] } : {}),
    ...(typeof record.colorBlindFriendly === 'boolean' ? { colorBlindFriendly: record.colorBlindFriendly } : {}),
    ...(typeof record.paletteShortcut === 'boolean' ? { paletteShortcut: record.paletteShortcut } : {}),
    ...(alerts === 'follow' || alerts === 'silent' || alerts === 'off' ? { pageNotifications: alerts } : {}),
    ...(typeof hours?.enabled === 'boolean' && clock(hours.start) && clock(hours.end) ?
      { pageQuietHours: { enabled: hours.enabled, start: hours.start, end: hours.end } } : {}),
  };
}

type DevicePatch = Partial<Omit<DeviceSettings, 'pageQuietHours'>> & {
  pageQuietHours?: Partial<DeviceSettings['pageQuietHours']>;
};

// 未落盘的改动只保留本页编辑的字段，免打扰时段也分别保存开关、开始和结束。
let unsaved: DevicePatch = {};
function stored(): DeviceSettings {
  let base: DeviceSettings;
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    base = { ...defaultDeviceSettings(), ...sanitise(raw ? JSON.parse(raw) : null) };
  } catch {
    // 本地存储不可用（隐私模式、配额满）：设置只在本次打开期间有效。
    base = current ?? defaultDeviceSettings();
  }
  return { ...base, ...unsaved, pageQuietHours: { ...base.pageQuietHours, ...unsaved.pageQuietHours } };
}

let current: DeviceSettings | null = null;
const listeners = new Set<() => void>();

export function readDeviceSettings(): DeviceSettings {
  current ??= stored();
  return current;
}

export function updateDeviceSettings({ pageQuietHours: hours, ...patch }: DevicePatch): void {
  unsaved = { ...unsaved, ...sanitise(patch) };
  if (hours) {
    unsaved.pageQuietHours = {
      ...unsaved.pageQuietHours,
      ...(typeof hours.enabled === 'boolean' ? { enabled: hours.enabled } : {}),
      ...(clock(hours.start) ? { start: hours.start } : {}),
      ...(clock(hours.end) ? { end: hours.end } : {}),
    };
  }
  // 先读最新的本机值，不依赖其他标签页 storage 事件的到达顺序。
  current = stored();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(KEY, JSON.stringify(current));
      unsaved = {};
    }
  } catch {
    // 存不下就只在本次有效，见上。
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // 别的标签页里改了设置，这边跟着变。
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== KEY) return;
    current = null;
    for (const notify of listeners) notify();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

export function useDeviceSettings(): DeviceSettings {
  return useSyncExternalStore(subscribe, readDeviceSettings, readDeviceSettings);
}
