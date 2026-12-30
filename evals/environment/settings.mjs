// 在临时服务中走正式设置页。只模拟电源读数和抑制器，不调用任何主机电源管理程序。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../apps/server/src/app.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';
import { temporary } from '../perf/host.mjs';
import { verifyRetention } from './retention.mjs';
import { verifyInstall } from './install.mjs';
import { verifyCheckpoints } from './checkpoints.mjs';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.SHELL;

const staticDir = process.env.MARINA_PROFILE_DIST ?? fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
const powerSwitch = '[data-setting="awake"] button[role=switch]';

async function verifyPower(browser, url, app, simulator) {
  const phone = await browser.page(url + '/#/settings', true);
  await phone.click('[data-dest=environment]');
  await phone.visible(powerSwitch);
  const checked = () => phone.evaluate(selector => document.querySelector(selector).getAttribute('aria-checked'), powerSwitch);
  assert.equal(await checked(), 'false');
  assert.equal(app.settings.get().keepAwake, false);
  assert.equal(simulator.starts, 0);

  await phone.click(powerSwitch);
  await phone.visible('[data-power-state="powerBattery"]');
  assert.equal(await checked(), 'true');
  assert.equal(app.getStatus().keepAwakeState, 'battery');
  assert.equal(simulator.starts, 0);
  simulator.supply = 'ac';
  await until(() => app.getStatus().keepAwakeState === 'active', '接电后开始工作');
  await phone.wait(() => !!document.querySelector('[data-power-state="powerActive"]'), '手机反映接电状态', 18000);
  assert.equal(simulator.starts, 1);
  const width = await phone.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  assert.deepEqual(width, [375, 375]);

  const desktop = await browser.page(url + '/#/settings');
  await desktop.click('[data-dest=environment]');
  await desktop.visible('[data-power-state="powerActive"]');
  await desktop.click('[data-dest=device]');
  await desktop.visible('select:has(option[value="zh-CN"])');
  await desktop.evaluate(() => {
    const select = document.querySelector('select:has(option[value="zh-CN"])');
    select.value = 'en';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await desktop.click('[data-dest=environment]');
  await desktop.wait(() => document.querySelector('[data-power-state]')?.textContent.includes('external power'), '英文状态提示');
  simulator.supply = 'battery';
  await until(() => simulator.releases === 1 && app.getStatus().keepAwakeState === 'battery', '拔电后的释放');
  await desktop.wait(() => !!document.querySelector('[data-power-state="powerBattery"]'), '桌面反映电池状态', 18000);
  await desktop.click(powerSwitch);
  await desktop.wait(() => !document.querySelector('[data-power-state]'), '关闭后不再显示生效提示');
  simulator.supply = 'ac';
  assert.equal(app.settings.get().keepAwake, false);
  assert.equal(app.getStatus().keepAwakeState, 'off');
  assert.equal(simulator.starts, 1);
  return { width: width[0], languages: ['zh-CN', 'en'], states: ['off', 'battery', 'active', 'battery', 'off'],
    starts: simulator.starts, releases: simulator.releases };
}

await temporary(async dir => {
  const simulator = { starts: 0, releases: 0, supply: 'battery' };
  const adapter = new FakeAdapter();
  const app = createApp({
    staticDir, dataDir: join(dir, 'db'), adapters: new Map([['fake', adapter]]), knownBinaries: [],
    power: { platform: 'linux', pollMs: 50, supply: async () => simulator.supply, start: () => {
      simulator.starts++;
      const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'],
        { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
      child.once('close', () => simulator.releases++);
      return child;
    } },
  });
  let browser;
  try {
    const { url } = await app.listen(0);
    browser = chrome(dir);
    const selected = name => process.argv.length === 2 || process.argv.includes('--' + name + '-only');
    const power = selected('power') ? await verifyPower(browser, url, app, simulator) : undefined;
    const retention = selected('retention') ? await verifyRetention(browser, url, app, dir) : undefined;
    const installation = selected('install') ? await verifyInstall(browser, url, app, dir, adapter) : undefined;
    const checkpoints = selected('checkpoints') ? await verifyCheckpoints(browser, url, app, dir, adapter) : undefined;
    assert.ok(power || retention || installation || checkpoints, '请选择 power、retention、install 或 checkpoints');
    console.log(JSON.stringify({ power, retention, installation, checkpoints }, null, 2));
  } finally {
    try { await browser?.close(); } finally { await app.close(); }
  }
});
