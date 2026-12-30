/**
 * 生产构建的本地验收。启动空白 Chrome 与临时主机，只运行测试专用的 OpenCode 对端。
 * npm run build:web && node --test evals/providers/profile-browser.mjs
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { providerFixture } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const dist = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const form = '.m-profiles__editor';

async function choose(page, selector, value) {
  await until(() => page.evaluate((s, v) => {
    const el = document.querySelector(s);
    return el && !el.disabled && [...el.options].some(row => row.value === v && !row.disabled);
  }, selector, value), '选择 ' + value);
  await page.evaluate((s, v) => {
    const el = document.querySelector(s);
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
}

async function replace(page, selector, value) {
  await page.visible(selector);
  await page.evaluate(s => {
    const input = document.querySelector(s);
    input.focus();
    input.select();
  }, selector);
  await page.fill(selector, value);
  assert.equal(await page.evaluate(s => document.querySelector(s).value, selector), value);
}

async function fits(page, selector) {
  const widths = await page.evaluate(s => {
    const el = document.querySelector(s);
    return [el.scrollWidth, el.clientWidth, document.documentElement.scrollWidth, innerWidth];
  }, selector);
  assert.ok(widths[0] <= widths[1] + 1 && widths[2] <= widths[3] + 1, JSON.stringify(widths));
}

async function createThread(page, profile, cwd, message) {
  await page.evaluate(() => { location.hash = '#/threads?new=1'; });
  await page.click('.m-new-thread[open] [data-model-picker]');
  await page.click('[data-model-tab=opencode]');
  await choose(page, '.m-picker__config', JSON.stringify(['opencode', profile.id]));
  await page.click('[data-model-menu][open] [data-model-id=""]');
  await page.visible('.m-create [data-model-picker][data-instance="' + profile.id + '"]');
  await page.wait(() => !document.querySelector('.m-form textarea[rows="2"]'), '隐藏启动参数');
  await page.click('.m-form [data-edit-path]');
  await replace(page, '.m-form input[placeholder="/path/to/project"]', cwd);
  await replace(page, '.m-form textarea[rows="3"]', message);
  // 提交栏向两侧延伸到抽屉内边距。以真正的滚动容器为准。
  await fits(page, 'dialog .m-sheet__body');
  await page.click('dialog .m-form button[type=submit]');
  await page.visible('.m-thread__status-row');
  await until(() => page.evaluate(label => document.querySelector('.m-thread__meta')?.innerText.includes(label), profile.label), '实例名称');
}

it('首启 · 默认程序未安装时，用户可以从两个独立实例中选一个发送第一条消息', async t => {
  const f = providerFixture(t, dist);
  await f.save('个人');
  const selected = await f.save('团队');
  const { url } = await f.app.listen(0);
  const browser = chrome(f.folder('first-use'));
  const next = '.m-welcome__body[aria-busy="false"] .m-welcome__actions .m-btn--primary:not([disabled])';
  try {
    const page = await browser.page(url + '/#/welcome', true);
    await page.visible('.m-welcome__notices');
    await page.click(next);
    await page.wait(() => ['个人', '团队'].every(label =>
      document.querySelector('.m-welcome__agents')?.textContent.includes(label)), '两个实例均可从向导进入');
    await fits(page, '.m-welcome__body');
    await page.click(next);
    await page.click('.m-welcome__alternative button');
    await choose(page, '.m-welcome__body select', 'instance:' + selected.id);
    const folder = f.folder('第一个项目');
    await replace(page, '.m-welcome__body input', folder);
    await replace(page, '.m-welcome__body textarea', '请介绍这个项目');
    await fits(page, '.m-welcome__body');
    await page.click(next);
    await page.visible('.m-thread__status-row');
    const [thread] = f.app.orchestrator.listThreads();
    assert.equal(thread.provider.instanceId, selected.id);
    await f.completed(thread.id);
    assert.equal(thread.cwd, folder);
    assert.deepEqual(f.launches().map(row => row.home), [selected.dataDir]);
  } finally { await browser.close(); }
});

it('提供方实例 · 真实页面创建与探测、桌面和手机独立排队、取消与恢复', async t => {
  assert.ok(existsSync(join(dist, 'index.html')), '请先运行 npm run build:web');
  const f = providerFixture(t, dist);
  const { url } = await f.app.listen(0);
  const browser = chrome(f.folder('chrome'));
  let current;
  try {
    const desktop = current = await browser.page(url + '/#/settings?section=instances');
    await desktop.wait(() => !!document.querySelector('.m-profiles[aria-busy="false"]') && !location.hash.includes('section='), '完成定位');
    await desktop.click('.m-profiles__head button.m-btn--primary');
    await choose(desktop, form + ' select', 'opencode');
    await replace(desktop, form + ' input[maxlength="72"]', '工作');
    await replace(desktop, form + ' input[maxlength="1024"]', f.program);
    await desktop.click(form + ' details summary');
    await replace(desktop, form + ' textarea:last-of-type', '--log-level\ninfo');
    const env = form + ' details label:last-of-type textarea';
    await replace(desktop, env, 'MARINA_GROUP=team alpha');
    await desktop.click(form + ' button[type=submit]');
    await desktop.visible('.m-profiles__row');
    const profile = (await f.call('provider.instanceSettings', {})).instances[0];
    assert.equal(profile.label, '工作');
    assert.equal(profile.env.MARINA_GROUP, 'team alpha');
    assert.deepEqual(profile.args, ['--log-level', 'info']);
    assert.deepEqual(f.entries(), []);
    await desktop.click('.m-profiles__row details summary');
    await desktop.click('.m-profiles__row details button[aria-expanded=false]');
    await desktop.visible('.m-profiles__login code');
    const command = await desktop.evaluate(() => document.querySelector('.m-profiles__login code').textContent);
    assert.ok(command.includes(profile.dataDir) && command.includes('auth login --standalone'));
    assert.doesNotMatch(command, /MARINA_GROUP|team alpha|--log-level/);
    assert.deepEqual(f.entries(), [], '仅查看命令不运行登录流程');
    await desktop.click('.m-profiles__row details button[aria-expanded=true]');
    await desktop.click('.m-profiles__row details summary');
    await desktop.click('.m-profiles__row button');
    await desktop.wait(() => document.querySelector('.m-profiles__check')?.innerText.includes('2.6.7'), '程序检查');
    await createThread(desktop, profile, f.folder('desktop'), 'ask');
    const first = f.app.orchestrator.listThreads()[0];
    await f.wait(first.id, 'waiting');
    assert.equal(f.launches()[0]?.home, profile.dataDir);
    assert.equal(f.launches()[0]?.group, 'team alpha');
    const mobile = current = await browser.page(url + '/#/settings?section=instances', true);
    await mobile.visible('.m-profiles__row');
    await mobile.click('.m-profiles__row details summary');
    await mobile.click('.m-profiles__row details button[aria-expanded=false]');
    await mobile.visible('.m-profiles__login code');
    await fits(mobile, '.m-profiles');
    await fits(mobile, '.m-profiles__login code');
    await mobile.click('.m-profiles__row button:nth-of-type(2)');
    await fits(mobile, form);
    await mobile.click(form + ' button[type=button]');
    await createThread(mobile, profile, f.folder('mobile'), '请排队');
    await mobile.wait(() => document.querySelector('.m-thread__waiting')?.innerText.includes('1'), '排队原因');
    const second = f.app.orchestrator.listThreads().find(row => row.id !== first.id);
    assert.equal(second.statusReason, 'provider:capacity:1:1');
    assert.equal(f.launches().length, 1);
    await fits(mobile, '.m-thread__head');
    await mobile.click('.m-thread__actions button.m-btn--danger');
    await f.wait(second.id, 'idle');
    await mobile.wait(() => !document.querySelector('.m-thread__waiting'), '取消等待');
    assert.equal(f.launches().length, 1);
    await mobile.fill('.m-composer__textarea', '再试');
    await mobile.click('.m-composer__row button.m-btn--primary');
    await mobile.visible('.m-thread__waiting');
    await f.call('thread.stop', { threadId: first.id });
    await f.completed(second.id);
    await mobile.wait(() => !document.querySelector('.m-thread__waiting'), '释放名额');
    assert.equal(f.launches().length, 2);
    assert.deepEqual(f.events(second.id).filter(e => e.type === 'message.delivery').map(e => e.state), ['failed', 'sent']);
    assert.ok(f.launches().every(entry => entry.home === profile.dataDir));
    assert.deepEqual(f.app.orchestrator.store.listPendingEffects(), []);
  } catch (error) {
    if (current) t.diagnostic(await current.evaluate(() => {
      const root = document.querySelector('dialog[open], .m-profiles, .m-thread');
      return (root?.innerText || document.body.innerText).slice(0, 720) + '\n' +
        [...(root?.querySelectorAll('select,button') ?? [])].map(e => [e.value, e.innerText.slice(0, 14), e.disabled].join('/')).join(' ');
    }).catch(() => '页面未就绪'));
    throw error;
  } finally { await browser.close(); }
});
