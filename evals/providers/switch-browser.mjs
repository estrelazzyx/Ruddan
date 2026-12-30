/** FR-PRV-08。两个隔离的 OpenCode 实例，真实 Web 客户端，临时回环主机和测试程序。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { providerFixture } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const dist = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const field = '.m-composer__textarea';
const submit = '.m-composer__row button';
const open = '.m-composer__toolbar [data-model-picker]:enabled';

async function choose(page, selector, value) {
  await until(() => page.evaluate((s, v) => {
    const el = document.querySelector(s);
    return el && !el.disabled && [...el.options].some(item => item.value === v && !item.disabled);
  }, selector, value), '选项可用');
  await page.evaluate((s, v) => {
    const el = document.querySelector(s);
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
}

async function fits(page) {
  const tooWide = await page.evaluate(() => {
    return [...document.querySelectorAll('html, dialog[open], .m-sheet__body, .m-switch, .m-switch__preview, .m-composer, .m-switch-selection, .m-composer__row, [data-provider-change]')]
      .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className || el.tagName, el.scrollWidth, el.clientWidth]);
  });
  assert.deepEqual(tooWide, []);
}

for (const width of [320, 1280]) {
  it('FR-PRV-08 · ' + width + 'px 切换实例，取消和预览过期保留草稿，逐字核对真实请求', async t => {
    const f = providerFixture(t, dist);
    const a = await f.save('原团队');
    const b = await f.save('新账号-' + '英文Name'.repeat(4));
    const { id, cwd } = await f.thread(a.id, '切换目录');
    const original = '第一条原始消息 ' + 'abcdefghijklmnopqrstuvwxyz'.repeat(10);
    await f.send(id, original);
    await f.completed(id);
    const agent = () => f.app.orchestrator.store.getThreadSpec(id).providerInstanceId;
    const { url } = await f.app.listen(0);
    const browser = chrome(f.folder('browser'));
    let page;
    const input = '  下一条消息原样保留\n  最后一行 🧭  ';
    const value = () => page.evaluate(s => document.querySelector(s)?.value, field);
    const excerpt = () => page.evaluate(() => document.querySelector('[data-switch-excerpt]')?.textContent);
    const preview = async () => {
      await page.click('[data-switch-check]:enabled');
      await page.visible('[data-switch-review="transfer"]');
      await fits(page);
      return excerpt();
    };
    const pick = async () => {
      await page.click(open);
      await choose(page, '.m-picker__config', JSON.stringify(['opencode', b.id]));
      await page.click('[data-model-menu][open] [data-model-id=""]');
      await page.visible('[data-switch-selected=transfer]');
      assert.equal(await page.evaluate(()=>!!document.querySelector('dialog[open]')),false);
      await page.click('[data-switch-edit]');
      await page.click('[data-switch-adjust]');
      await choose(page, '[data-switch-budget]', '2048');
    };
    try {
      page = await browser.page(url + '/#/threads/' + id, width < 600, { width });
      await page.fill(field + ':enabled', input);
      assert.equal(await value(), input);
      await pick();
      const first = await preview();
      assert.ok(first.includes(original));
      assert.equal(agent(), a.id);
      assert.equal(f.launches().length, 1);
      await page.click('[data-switch-revise]');
      await page.visible('[data-switch-history]');
      assert.equal(await page.evaluate(() => document.querySelector('[data-switch-budget]').value), '2048');
      assert.equal(await page.evaluate(() => document.querySelector('.m-switch__target [data-model-picker]').dataset.instance), b.id);
      await choose(page, '[data-switch-history]', 'fresh');
      await page.wait(() => !document.querySelector('[data-switch-review]'), '修改设置清除预览');
      await page.click('[data-switch-check]:enabled');
      await page.visible('[data-switch-review="none"]');
      assert.equal(await excerpt(), undefined);
      await page.click('[data-switch-apply]');
      await page.visible('[data-switch-selected="none"]');
      await fits(page);
      await page.click('[data-switch-clear]');
      assert.equal(await value(), input);
      assert.equal(agent(), a.id);
      await pick();
      await preview();
      await page.click('[data-switch-apply]');
      await page.visible('[data-switch-selected="transfer"]');
      await fits(page);
      // 模拟另一设备先发一条到 A，旧摘录不可提交。用户必须查看新摘录。
      await f.send(id, '另一设备的新消息');
      await f.completed(id, 2);
      await page.click(submit + ':enabled');
      await page.wait(() => document.querySelector('[data-switch-selected]')?.textContent.includes('发送前请重新预览') ||
        document.querySelector('[data-switch-selected]')?.textContent.includes('Preview again'), '拒绝过期摘录');
      assert.equal(await value(), input);
      assert.equal(await page.evaluate(s => document.querySelector(s).disabled, submit), true);
      assert.equal(agent(), a.id);
      assert.equal(f.launches().length, 1);
      await page.click('[data-switch-edit]:enabled');
      const exact = await preview();
      assert.ok(exact.includes(original) && exact.includes('另一设备的新消息'));
      await page.click('[data-switch-apply]');
      assert.equal(await value(), input);
      await page.click(submit + ':enabled');
      await f.completed(id, 3);
      await page.visible('[data-provider-change="transfer"]');
      await page.wait(() => !document.querySelector('[data-switch-selected]'), '切换完成');
      assert.equal(await value(), '');
      assert.equal(agent(), b.id);
      await fits(page);
      const records = readFileSync(join(cwd, '.fake-opencode-requests.jsonl'), 'utf8').trim().split('\n').map(str => JSON.parse(str));
      assert.deepEqual(records.filter(r => r.path.endsWith('/prompt')).map(r => r.body.text),
        [original, '另一设备的新消息', exact + '\n\n---\n\n' + input]);
      assert.deepEqual(f.launches().map(entry => entry.home), [a.dataDir, b.dataDir]);
      assert.deepEqual(f.events(id).filter(e => e.type === 'user.message').map(e => e.text), [original, '另一设备的新消息', input]);
      assert.equal(f.events(id).filter(e => e.type === 'thread.providerChanged').length, 1);
      assert.equal((await f.call('thread.list', {})).threads.length, 1);
    } catch (error) {
      if (page) t.diagnostic(await page.evaluate(() => document.body.innerText.slice(-520)).catch(() => '尚未载入'));
      throw error;
    } finally { await browser.close(); }
  });
}
