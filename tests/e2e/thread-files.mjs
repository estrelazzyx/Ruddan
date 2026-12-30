// 仅使用独立 Chrome、临时 Git 仓库和回环设备，复制不写入系统剪贴板。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { git, makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { withMobileHost } from './mobile-host.mjs';
import { until } from './chrome.mjs';
import { pairDevice, verifyWidth } from './cross-environment-inbox.mjs';

const { values } = parseArgs({ options: { dist: { type: 'string' }, screenshots: { type: 'string' } } });
process.env.GIT_ALLOW_PROTOCOL = 'file';
const files = '[data-files-panel]';
const sample = 'src/测试 组件.tsx';
const row = path => files + ' [data-entry="' + path + '"]';
const example = 'export const component = "<b>界面预览</b>";\n';
const other = '独立工作树内的新内容\n';
const content = '[data-file-content]';

async function shot(page, tag) {
  await verifyWidth(page);
  const overflow = await page.evaluate(() => [...document.querySelectorAll(
    '[data-files-panel],.m-file-list,.m-file-heading,.m-file-controls,.m-file-preview,.m-file-search,[data-file-content],.m-file-list button')]
    .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.clientWidth, el.scrollWidth]));
  assert.deepEqual(overflow, [], tag);
  if (values.screenshots) {
    mkdirSync(values.screenshots, { recursive: true });
    writeFileSync(join(values.screenshots, page.width + '-' + tag + '.png'), await page.screenshot());
  }
}

async function menu(page) {
  if (page.width < 640) {
    await page.click('[data-workspace-menu]');
    await page.visible('[data-workspace-rail]');
  }
}

async function open(page) {
  await page.visible('.m-thread h1[title]');
  if (!await page.evaluate(() => !!document.querySelector('[data-files-panel]')?.getClientRects().length)) {
    await menu(page);
    await page.click('[data-thread-files][data-workspace-tool=files]');
  }
  await page.visible(row('src'));
}

async function desktopTree(page) {
  await open(page);
  async function resize(key, steps) {
    await page.evaluate(() => document.querySelector('.m-terminal-dock__split').focus());
    for (let i = 0; i < steps; i++) await page.press(key, { shift: true });
  }
  const expand = '[data-file-expand="src"]';
  await resize('ArrowLeft', 4);
  await page.click(expand);
  await page.visible(row(sample));
  await page.click(row(sample));
  await page.visible(content);
  await page.visible(expand + '[aria-expanded=true]');
  await page.visible(row(sample) + '[aria-current=true]');
  const measures = async () => page.evaluate(() => {
    const box = s => document.querySelector(s).getBoundingClientRect();
    const panel = box('[data-files-panel]'), dir = box('.m-file-directory'), file = box('.m-file-preview');
    const area = box('.m-terminal-dock__body'), code = box('[data-file-content]');
    return {
      width: Math.round(panel.width), tree: Math.round(dir.width), preview: Math.round(file.width),
      height: Math.round(panel.height), codeHeight: Math.round(code.height),
      fills: panel.height >= area.height - 32, separate: dir.right <= file.left + 1 && dir.width > 0,
    };
  });
  const wide = await measures();
  assert.ok(wide.separate && wide.fills && wide.codeHeight > wide.height * .7, JSON.stringify(wide));
  await shot(page, 'tree');
  await page.click(row('src/lib'));
  await page.visible(row('src/lib/util.ts'));
  await page.click(row('src/lib/util.ts'));
  await page.visible(content);
  assert.equal(await page.evaluate(() => document.querySelector('[data-file-content]').textContent), 'export const ok = true;');
  await page.click('[data-file-back]');
  await page.wait(() => document.activeElement?.dataset.entry === 'src/lib/util.ts', '回到原目录焦点');
  await page.click('.m-file-heading nav button');
  await page.visible(row('src'));
  await page.fill('.m-file-search input', '组件');
  await page.press('Enter');
  await page.visible(row(sample));
  await page.click(row(sample));
  await page.visible(content);
  await resize('ArrowRight', 5);
  await page.wait(() => !document.querySelector('.m-file-directory').getClientRects().length, '窄文件栏收拢为预览');
  const compact = await measures();
  assert.ok(compact.tree === 0 && compact.preview === compact.width && compact.fills, JSON.stringify(compact));
  assert.equal(await page.evaluate(() => document.querySelector('[data-file-content]').textContent), example);
  await shot(page, 'compact');
  await resize('ArrowLeft', 5);
  await page.visible(row(sample) + '[aria-current=true]');
  assert.equal(await page.evaluate(() => document.querySelector('.m-file-search input').value), '组件');
  await page.click('[data-file-back]');
  await page.wait(() => document.activeElement?.dataset.entry?.includes('组件'), '侧栏缩放后返回选中文件');
  await page.click('[data-file-clear]');
  await page.visible(row('src'));
  await page.click(expand);
  await page.visible(row(sample));
  await page.click(expand);
  assert.equal(await page.evaluate(() => !!document.querySelector('.m-file-branch')), false);
  console.log(JSON.stringify({ wide, compact, expanded: true, searchPreserved: true }));
}

async function check(page, expected) {
  await open(page);
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-entry=".env"], [data-entry="ignored"]')), false);
  await page.click(row('src'));
  await page.visible(row(sample));
  await shot(page, 'directory');
  await page.click(row(sample));
  await page.visible(content);
  assert.equal(await page.evaluate(() => document.querySelector('[data-file-content]').textContent), expected);
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-file-content] b')), false);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async value => { window.copiedFile = value; },
    } });
  });
  await page.click('[data-file-copy]');
  assert.equal(await page.evaluate(() => window.copiedFile), sample);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} });
  });
  await page.click('[data-file-copy]');
  await page.visible('.m-file-preview input[readonly]');
  assert.equal(await page.evaluate(() => document.querySelector('.m-file-preview input[readonly]').value), sample);
  await shot(page, 'preview');
  await page.click('[data-file-back]');
  await page.wait(() => document.activeElement?.dataset.entry?.includes('组件'), '返回定位到同一文件');
  await page.click('.m-file-heading nav button');
  await page.visible(row('src'));
  await page.fill('.m-file-search input', '组件');
  await page.press('Enter');
  await page.visible(row(sample));
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.m-file-list button')].map(el => el.dataset.entry)), [sample]);
  await page.click(row(sample));
  await page.visible(content);
  await page.click('[data-file-back]');
  await page.visible(row(sample));
  assert.equal(await page.evaluate(() => document.querySelector('.m-file-search input').value), '组件');
  await page.click('[data-file-clear]');
  await page.visible(row('src'));
  await page.click(row('example.bin'));
  await page.wait(() => document.querySelector('.m-file-preview .m-file-note')?.textContent.includes('UTF-8'), '二进制不可预览提示');
  await page.click('[data-file-back]');
  await page.click(row('src'));
  await page.click(row(sample));
  await page.visible(content);
  console.log(JSON.stringify({ width: page.width, browse: true, copyRelative: true, manualCopy: true, searchBack: true }));
}

await withMobileHost({ dist: values.dist }, async host => {
  const { admin, directory, local, port, browser } = host;
  const repo = realpathSync(makeRepo(directory, 'file-preview'));
  const marker = 'long-'.repeat(16) + '中英文.txt';
  const create = async worktree => (await admin.call('thread.create', {
    driverId: 'fake', command: [process.execPath], projectRoot: repo, title: worktree, worktree,
  })).thread;
  const main = await create('root');
  const tree = await create('new');
  for (const thread of [main, tree]) {
    write(join(thread.cwd, 'src/lib/util.ts'), 'export const ok = true;');
    write(join(thread.cwd, sample), thread === main ? example : other);
    write(join(thread.cwd, 'src', marker), 'long name');
    write(join(thread.cwd, '.gitignore'), 'ignored/\n');
    write(join(thread.cwd, 'ignored', '组件.md'), 'not shown');
    write(join(thread.cwd, '.env'), 'fixture only');
    writeFileSync(join(thread.cwd, 'example.bin'), Buffer.from([0, 1, 2]));
  }
  const rootState = git(repo, ['status', '--porcelain']);
  const url = (hostUrl, id) => hostUrl + '/#/threads/' + id;
  const page = async (base, id, width) => ({
    ...await browser.page(url(base, id), width < 640, { width, height: width < 640 ? 620 : 900 }), width,
  });
  const desktop = await page(local.url, main.id, 1280);
  await desktopTree(desktop);
  await check(desktop, example);
  await desktop.evaluate(id => { location.hash = '#/threads/' + id; }, tree.id);
  await until(() => desktop.evaluate(id => location.hash === '#/threads/' + id &&
    !document.querySelector('[data-file-content]'), tree.id), '切换对话后移除旧内容');
  await open(desktop);
  await desktop.click(row('src'));
  await desktop.click(row(sample));
  await desktop.visible(content);
  assert.equal(await desktop.evaluate(() => document.querySelector('[data-file-content]').textContent), other);
  const remote = 'http://127.0.0.1:' + port;
  const phone = await page(remote, tree.id, 320);
  await pairDevice(phone, host, '.m-join', 'controller');
  await check(phone, other);
  const devices = (await admin.call('session.list', {})).devices;
  assert.equal(devices.length, 1);
  await admin.call('session.revokeDevice', { deviceId: devices[0].id });
  await phone.wait(() => !document.querySelector('[data-file-content]'), '撤销授权清除预览');
  const viewer = await page(remote, tree.id, 375);
  await pairDevice(viewer, host, '.m-join', 'viewer');
  await viewer.visible('.m-thread h1[title]');
  await menu(viewer);
  await viewer.visible('[data-workspace-tool=browser]');
  assert.equal(await viewer.evaluate(() => !!document.querySelector('[data-thread-files], [data-workspace-tool=files], [data-files-panel]')), false);
  assert.equal(host.fake.sessions.length, 0);
  assert.equal(git(repo, ['status', '--porcelain']), rootState);
  console.log(JSON.stringify({ switchThread: true, revokedCleared: true, viewerHidden: true, writes: 0 }));
});
