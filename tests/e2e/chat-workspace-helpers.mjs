import assert from 'node:assert/strict';
import { until } from './chrome.mjs';

export const form = '.m-composer__textarea:enabled';
export const val = (page, selector) => page.evaluate(s => document.querySelector(s)?.value, selector);
export const go = (page, path) => page.evaluate(value => { location.hash = value; }, path);
export const select = (page, selector) => page.evaluate(s => document.querySelector(s).select(), selector);
export async function choose(page, selector, value) {
  await page.visible(selector);
  await page.evaluate((selector,value) => {
    const el = document.querySelector(selector);
    el.value=value;
    if (el.value !== value || el.disabled) throw new Error('不可选 ' + value + ' ' + selector);
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }, selector, value);
}
export const tool = id => '[data-workspace-tool=' + id + ']';

export async function findSetting(page, term, key) {
  const dest = '[data-go-setting$="setting=' + key + '"]';
  await page.fill('[data-find-settings]', term);
  await page.visible(dest);
  assert.equal(await page.evaluate(s => document.querySelector(s)?.ariaSelected, dest), 'true', term);
  await page.press('Enter');
  await until(() => page.evaluate(k => document.activeElement?.closest('[data-setting]')?.dataset.setting === k &&
    document.activeElement.closest('[data-setting]')?.matches('[data-located]'), key), '定位 ' + term);
}
