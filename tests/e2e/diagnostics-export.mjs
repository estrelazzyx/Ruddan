// DP-12、FR-OPS-04、FR-OPS-09。两个全新配置分别验证有无离线缓存时首次打开诊断页。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { withMobileHost } from './mobile-host.mjs';
import { route as loopback } from './loopback-route.mjs';

const heading = '.m-diag .m-page-head button:enabled';
const checkbox = '.m-diag__check input';
const route = page => page.evaluate(() => { location.hash = '/diagnostics?section=export'; });

async function openOffline(page, cached, link, port) {
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource')
    .some(entry => entry.name.includes('/assets/DiagnosticsPage-'))), false, '首次进入前不加载诊断模块');
  if (cached) {
    await page.evaluate(async () => { await navigator.serviceWorker.register('/marina-sw.js', { updateViaCache: 'none' }); });
    await page.wait(() => !!navigator.serviceWorker.controller, '离线缓存接管');
    const paths = await page.evaluate(async () => {
      const key = (await caches.keys()).find(name => name.startsWith('marina-shell-'));
      return (await (await caches.open(key)).keys()).map(req => new URL(req.url).pathname);
    });
    for (const ext of ['js', 'css']) {
      assert.ok(paths.some(name => name.includes('/DiagnosticsPage-') && name.endsWith('.' + ext)), '应缓存诊断页 ' + ext);
    }
  } else {
    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), false);
  }
  await page.network(true);
  link.disconnect();
  try {
    await page.wait(() => !navigator.onLine, '进入离线状态');
    assert.equal(await page.evaluate(() => fetch('/?check-network=1').then(() => true, () => false)), false);
    await route(page);
    if (cached) {
      await page.visible('.m-diag h1');
      await page.visible(checkbox);
    } else {
      await page.visible('.m-diag-unavailable [role=alert]');
      await page.click('.m-diag-unavailable summary');
      assert.equal(await page.evaluate(() => document.querySelectorAll('.m-diag-unavailable details[open] dt').length), 6);
      await page.click('.m-diag-unavailable a');
      await page.visible('.m-inbox');
      await route(page);
      await page.visible('.m-diag-unavailable button');
    }
  } finally {
    link.connect(port);
    await page.network(false);
  }
  await page.wait(() => navigator.onLine, '恢复联网');
  if (!cached) await page.click('.m-diag-unavailable button');
  await page.visible(heading);
  await page.wait(() => !location.hash.includes('section=export'), '诊断页键盘定位完成');
  assert.equal(await page.evaluate(s => document.querySelector(s).checked, checkbox), false);
}

async function download(page, downloads, selector, name) {
  await page.click(selector);
  const size = await downloads.next();
  assert.ok(size > 0, '导出不得为空');
  const dir = downloads.directory;
  const files = readdirSync(dir).filter(file => /^ruddan-diagnostics-\d{4}-\d{2}-\d{2}\.json$/.test(file));
  assert.equal(files.length, 1);
  const actual = join(dir, files[0]);
  const data = readFileSync(actual, 'utf8');
  assert.equal(Buffer.byteLength(data), size);
  renameSync(actual, join(dir, name + '.json'));
  await page.visible('.m-toast--info');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.m-toast--success').length), 0);
  return { data, size, bundle: JSON.parse(data) };
}

async function check({ admin, app, browser, directory, local }, cached, link) {
  const title = '不会随诊断文件分享的线程';
  const { thread } = await admin.call('thread.create', {
    title, cwd: directory, driverId: 'fake', command: [process.execPath],
  });
  const port = Number(new URL(local.url).port);
  link.connect(port);
  const page = await browser.page(link.url + '/#/settings', true);
  await page.visible('.m-indexed__body[data-settings-ready=true]');
  await openOffline(page, cached, link, port);
  const downloads = await browser.downloads();
  const first = await download(page, downloads, heading, 'redacted');
  assert.equal(first.bundle.paths, 'redacted');
  assert.equal(first.bundle.environment.dataDir, '…/db');
  assert.equal(first.bundle.diagnostics, null, '定位和导出不自动运行诊断');
  assert.ok(!first.data.includes(directory));
  await page.click(checkbox);
  const quick = await download(page, downloads, heading, 'quick');
  assert.equal(quick.bundle.paths, 'redacted', '顶部一键导出始终隐藏完整路径');
  assert.equal(quick.bundle.environment.dataDir, '…/db');
  assert.ok(!quick.data.includes(directory));
  assert.ok(await page.evaluate(s => document.querySelector(s).checked, checkbox), '顶部快捷导出不改变下方选择');
  const second = await download(page, downloads, '.m-diag__check + button:enabled', 'full');
  assert.equal(second.bundle.paths, 'full');
  assert.equal(realpathSync(second.bundle.environment.dataDir), realpathSync(join(directory, 'db')));
  await page.wait(() => !document.querySelector('.m-diag__check input').checked, '完整路径仅包含在本次保存中');
  for (const { data, bundle } of [first, quick, second]) {
    for (const field of [title, thread.id, app.getStatus().environmentId]) assert.ok(!data.includes(field));
    assert.deepEqual(Object.keys(bundle).sort(), ['adapters', 'diagnostics', 'discovery', 'environment', 'generatedAt', 'paths', 'usage']);
  }
  assert.equal(readFileSync(join(downloads.directory, 'redacted.json'), 'utf8'), first.data);
  return { cached, openedOffline: cached, guideAndRetry: !cached, redactedBytes: first.size, quickBytes: quick.size, fullBytes: second.size };
}

const { values } = parseArgs({ options: { dist: { type: 'string' } } });
for (const cached of [false, true]) {
  const link = await loopback();
  try {
    console.log(JSON.stringify(await withMobileHost({ dist: values.dist }, host => check(host, cached, link))));
  } finally { link.close(); }
}
