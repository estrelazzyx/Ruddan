import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readDeviceSettings, updateDeviceSettings } from './deviceSettings.ts';

it('FR-OPS-01 兼容旧偏好，跨标签不覆盖刚关闭的页面提醒，禁止存储时仍保留本次选择', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let raw = JSON.stringify({ theme: 'dark', locale: 'en', paletteShortcut: 'false',
    pageNotifications: 'unknown', pageQuietHours: { enabled: true, start: '24:10', end: '07:00' }, keepAwake: true });
  let denied = false;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem() { return raw; },
    setItem(key: string, value: string) {
      assert.equal(key, 'marina.device.v1');
      if (denied) throw new Error('不可写');
      raw = value;
    },
  } });
  try {
    const device = readDeviceSettings();
    assert.equal(device.theme, 'dark');
    assert.equal(device.paletteShortcut, true);
    assert.equal(device.pageNotifications, 'follow');
    assert.equal(device.pageQuietHours.enabled, false);
    assert.equal('keepAwake' in device, false);
    // 同源另一标签页已完成写入，本页还未收到 storage 事件。
    raw = JSON.stringify({ ...device, pageNotifications: 'off' });
    updateDeviceSettings({ paletteShortcut: false });
    assert.equal(JSON.parse(raw).pageNotifications, 'off');
    assert.equal(JSON.parse(raw).paletteShortcut, false);
    const saved = raw;
    denied = true;
    updateDeviceSettings({ pageNotifications: 'silent' });
    updateDeviceSettings({ pageQuietHours: { enabled: true, start: '23:10' } });
    updateDeviceSettings({ theme: 'light' });
    assert.equal(readDeviceSettings().pageNotifications, 'silent');
    assert.equal(readDeviceSettings().theme, 'light');
    assert.equal(raw, saved);
    denied = false;
    const other = JSON.parse(raw);
    other.pageQuietHours.end = '06:45';
    raw = JSON.stringify(other);
    updateDeviceSettings({ pageQuietHours: { start: '24:01' } });
    assert.deepEqual(JSON.parse(raw).pageQuietHours, { enabled: true, start: '23:10', end: '06:45' });
    updateDeviceSettings({ pageQuietHours: { enabled: true, start: '23:55', end: '01:05' } });
    assert.equal(JSON.parse(raw).theme, 'light');
    assert.equal(JSON.parse(raw).pageNotifications, 'silent');
    assert.equal(JSON.parse(raw).pageQuietHours.end, '01:05');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
