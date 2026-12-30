// FR-ORG-05、06 · 独立回环服务、手动时钟、测试仓库与模拟驱动，不安装系统定时任务。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { signWebhook } from '@marina/trigger-core';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { ManualClock, minute } from '../../apps/server/test/trigger-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const images = process.env.MARINA_TRIGGER_IMAGES;

async function choose(page, selector, value) {
  await page.visible(selector);
  await page.evaluate((s, selected) => {
    const select = document.querySelector(s);
    select.value = selected;
    if (select.value !== selected) throw new Error('找不到选项');
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
}

it('定时任务与 Webhook · 本机中英入口、预览与确认、监督模式、记录往返和停用', async t => {
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock, staticDir });
  const { url } = await f.app.listen(0);
  const profile = join(f.dir, 'browser');
  mkdirSync(profile);
  const browser = chrome(profile);
  let page;
  const capture = async name => {
    if (images && page) writeFileSync(join(images, name + '.png'), await page.screenshot());
  };
  const fit = async () => assert.deepEqual(await page.evaluate(() => ({
    active: document.querySelector('.m-indexed__panel:not([hidden])')?.id,
    overflow: [...document.querySelectorAll('html, .m-settings, .m-triggers, .m-triggers__form, .m-triggers__item, .m-triggers__run')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName),
  })), { active: 'panel-triggers', overflow: [] });
  const list = () => f.call('trigger.list', {});
  const number = () => f.claude.sessions.length;
  try {
    for (const width of [320, 1280]) {
      const webhook = width === 1280;
      const secret = randomUUID();
      const name = webhook ? 'Review an incoming report' : '汇总今天的项目变更';
      const before = number();
      page = await browser.page(url + '/#/settings', !webhook, { width, height: webhook ? 840 : 568 });
      if (webhook) await choose(page, '.m-settings select:has(option[value="zh-CN"])', 'en');
      await page.click('[data-dest=triggers]');
      await page.visible('[data-add-trigger]');
      assert.equal(await page.evaluate(() => document.querySelector('#trigger-title').textContent),
        webhook ? 'Scheduled tasks & webhooks' : '定时任务与 Webhook');
      await fit();
      await capture('start-' + width);
      await page.click('[data-dest=providers]');
      await page.visible('#panel-providers:not([hidden]) h2');
      await page.click('.m-app__palette');
      const prompt = '.m-palette [role=combobox]';
      const destination = '.m-palette [data-command="settings:triggers"]';
      for (const term of webhook ? ['Schedules & webhooks', 'workflow'] : ['定时与 Webhook', '工作流']) {
        await page.visible(prompt);
        await page.evaluate(s => document.querySelector(s).select(), prompt);
        await page.fill(prompt, term);
        await page.visible(destination);
        assert.equal(await page.evaluate(s => document.querySelector(s + ' .m-palette__label').textContent, destination),
          webhook ? 'Scheduled tasks & webhooks' : '定时任务与 Webhook');
      }
      await capture('command-' + width);
      await page.click(destination);
      await page.visible('#panel-triggers:not([hidden]) [data-add-trigger]');
      await fit();
      if (webhook) {
        await page.click('[data-add-trigger]');
        await choose(page, '[data-trigger-kind]', 'webhook');
        await page.fill('[data-trigger-key]', 'temporary-value');
        await page.click('[data-dest=providers]');
        await page.visible('#panel-providers:not([hidden]) h2');
        assert.equal(await page.evaluate(() => !!document.querySelector('[data-trigger-key]')), false);
        await page.click('[data-dest=triggers]');
      }
      await page.click('[data-add-trigger]');
      await page.fill('[data-trigger-name]', name);
      await page.fill('[data-trigger-prompt]', 'summarize changes');
      await page.wait(() => document.querySelector('[data-trigger-project]')?.options.length > 1, '项目目录');
      await choose(page, '[data-trigger-project]', f.repo);
      await page.click('.m-triggers [data-model-picker]');
      await page.click('[data-model-tab=claude]');
      await page.click('[data-model-id="claude-sonnet-5-6"]');
      await page.visible('.m-triggers [data-model="claude-sonnet-5-6"]');
      await capture('model-' + width);
      await choose(page, '[data-trigger-kind]', webhook ? 'webhook' : 'cron');
      if (webhook) {
        assert.equal(await page.evaluate(() => document.querySelector('[data-trigger-key]').value), '');
        assert.equal(await page.evaluate(() => document.querySelector('[data-trigger-signed]').checked), true);
        await page.fill('[data-trigger-key]', secret);
      } else {
        await choose(page, '[data-trigger-misfire]', 'catchUp');
        await page.click('[data-trigger-preview]');
        await page.visible('[data-trigger-times]');
        assert.equal(await page.evaluate(() => document.querySelector('[data-trigger-times]').textContent.split(' · ').length), 3);
      }
      await fit();
      await capture('editor-' + width);
      await page.click('[data-trigger-save]');
      await page.visible('[data-trigger-enabled=false]');
      assert.equal(clock.alarms.size, 0);
      assert.equal(number(), before);
      const summary = await list();
      const item = summary.rules[0];
      assert.equal(item.name, name);
      assert.equal(item.model, 'claude-sonnet-5-6');
      assert.equal(item.projectId, f.repo);
      assert.equal(item.enabled, false);
      assert.ok(!JSON.stringify(summary).includes(secret));
      await page.click('[data-trigger-switch]');
      await page.click('[data-trigger-cancel]');
      assert.equal((await list()).rules[0].enabled, false);
      await page.click('[data-trigger-switch]');
      await fit();
      await capture('confirm-' + width);
      await page.click('[data-trigger-confirm]');
      await page.visible('[data-trigger-enabled=true]');
      let post;
      if (webhook) {
        await page.click('.m-triggers__address summary');
        const callback = await page.evaluate(() => document.querySelector('[data-trigger-url]').textContent);
        assert.equal(callback, url + item.hookPath);
        assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/api\/hooks\/[a-f0-9-]{36}$/);
        const body = JSON.stringify({ example: true, mode: 'fullAccess', project: 'not-a-target' });
        const timestamp = String(clock.now());
        post = async () => (await fetch(callback, { method: 'POST', body, headers: {
          'X-Ruddan-Timestamp': timestamp, 'X-Ruddan-Event-Id': 'browser-only',
          'X-Ruddan-Signature': signWebhook(Buffer.from(secret), timestamp, Buffer.from(body)),
        } })).status;
        assert.equal(await post(), 202);
        assert.equal(await post(), 200);
      } else {
        const active = (await list()).rules[0];
        assert.ok(active.nextAt > clock.now());
        clock.advance(active.nextAt - clock.now());
      }
      // 新状态须由真实订阅出现，不手动刷新页面。
      await until(() => page.evaluate(n => document.querySelectorAll('[data-run-state=completed]').length === n, before + 1), '任务已完成');
      assert.equal(number(), before + 1);
      assert.equal(f.claude.sessions[before].received.length, 1);
      const latest = (await list()).runs[0];
      const thread = f.app.orchestrator.getThread(latest.threadId);
      assert.equal(thread.mode, 'supervised');
      assert.equal(thread.projectId, f.repo);
      await page.evaluate(() => document.querySelector('[data-trigger-row]').scrollIntoView({ block: 'center' }));
      await fit();
      await capture('run-' + width);
      const original = await page.evaluate(() => location.hash);
      for (const back of ['history','link']) {
        await page.click('[data-trigger-row]');
        await until(() => page.evaluate(id => location.hash === '#/threads/' + id + '?from=triggers' &&
          !!document.querySelector('.m-thread__head'), latest.threadId), '打开任务对话');
        if (back === 'history') await page.back();
        else await page.click('.m-thread__head a[href="#/settings?panel=triggers"]');
        await until(() => page.evaluate(id => document.activeElement?.dataset.triggerRow === id, latest.id), '返回原任务');
        assert.equal(await page.evaluate(() => location.hash), original);
        await fit();
      }
      await page.click('[data-trigger-switch]');
      await page.visible('[data-trigger-enabled=false]');
      if (post) assert.equal(await post(), 404);
      clock.advance(1440 * minute);
      assert.equal(number(), before + 1);
      await page.click('[data-trigger-remove]');
      await page.click('[data-trigger-confirm]');
      await page.wait(() => !document.querySelector('[data-trigger-rule]'), '移除任务');
      assert.equal((await list()).rules.length, 0);
      assert.equal(clock.alarms.size, 0);
      assert.equal(f.app.orchestrator.listThreads().length, before + 1);
    }
  } catch (err) {
    await capture('failed');
    throw err;
  } finally { await browser.close(); }
});

it('FR-ORG-09 · 手机配置跨智能体工作流，等待项目验证并逐项确认，回到先前对话', async t => {
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock, staticDir }, [], ['claude', 'codex']);
  const { url } = await f.app.listen(0);
  const profile = join(f.dir, 'flow-browser');
  mkdirSync(profile);
  const browser = chrome(profile);
  let page;
  const capture = async name => {
    if (images && page) writeFileSync(join(images, 'flow-' + name + '.png'), await page.screenshot());
  };
  const list = () => f.app.ctx.triggers.repo.list(url);
  const current = () => list().runs[0];
  const fit = async () => assert.deepEqual(await page.evaluate(() =>
    [...document.querySelectorAll('html, .m-triggers, [data-flow-step], [data-flow-progress], [data-flow-gate], .m-triggers__plan')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName)), []);
  try {
    page = await browser.page(url + '/#/settings?panel=triggers', true, { width: 320, height: 568 });
    await page.click('[data-add-trigger]');
    await page.fill('[data-trigger-name]', '复核工作流');
    await page.fill('[data-trigger-prompt]', '汇总变更');
    await page.wait(() => document.querySelector('[data-trigger-project]')?.options.length > 1, '读取项目');
    await choose(page, '[data-trigger-project]', f.repo);
    await page.click('.m-triggers [data-model-picker]');
    await page.click('[data-model-tab=claude]');
    await page.click('[data-model-levels="claude-opus-5-5"]');
    await page.click('[data-effort=max]');
    await page.visible('.m-triggers [data-current-effort=max]');
    await page.click('[data-flow-builder] summary');
    await page.click('[data-flow-add=verify]');
    await page.click('[data-flow-add=approval]');
    await page.fill('[data-flow-step=approval] textarea', '已核对变更吗？');
    await page.click('[data-flow-add=approval]');
    await page.fill('[data-flow-step=approval] + [data-flow-step=approval] textarea', '继续交给复核者吗？');
    await page.click('[data-flow-add=agent]');
    await page.visible('[data-trigger-save]:disabled');
    await page.fill('[data-flow-step=agent] textarea', '只复核，不改动文件');
    await page.click('[data-flow-step=agent] [data-model-picker]');
    await page.click('[data-model-tab=codex]');
    await page.click('[data-model-levels="gpt-6.3-astra"]');
    await page.click('[data-effort=persistent]');
    await page.visible('[data-flow-step=agent] [data-current-effort=persistent]');
    await fit();
    await capture('editor');
    await page.click('[data-trigger-save]:enabled');
    await page.visible('[data-trigger-enabled=false]');
    assert.equal(f.claude.sessions.length + f.codex.sessions.length, 0);
    assert.equal(clock.alarms.size, 0);
    assert.equal(list().rules[0].steps.length, 4);
    await page.click('[data-trigger-edit]');
    await page.visible('[data-flow-step=agent] [data-current-effort=persistent]');
    await page.visible('.m-triggers [data-current-effort=max]');
    await page.click('[data-trigger-editor] .m-triggers__bar button');
    await page.click('[data-trigger-switch]');
    await page.visible('.m-triggers__confirm .m-triggers__plan');
    assert.match(await page.evaluate(() => document.querySelector('.m-triggers__confirm').innerText), /持续/);
    await fit();
    await page.click('[data-trigger-confirm]');
    await page.visible('[data-trigger-enabled=true]');
    clock.advance(list().rules[0].nextAt - clock.now());
    await page.visible('[data-flow-gate=verify]');
    const first = current().threadId;
    assert.equal(f.app.orchestrator.getThread(first).effort, 'max');
    const command = [process.execPath, '-e', 'process.exit(0)'];
    writeFileSync(join(f.repo, 'marina.json'), JSON.stringify({ verify: command }));
    await page.click('[data-flow-decision=check]');
    await page.visible('[data-flow-reviewed]');
    assert.equal(await page.evaluate(() => {
      const button = document.querySelector('[data-flow-decision=check]');
      const r = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), true, '核对后停留在原步骤');
    assert.equal(f.app.orchestrator.modules.workspace.commandApproval({ projectRoot: f.repo, kind: 'verify', command }).approved, false);
    assert.equal(current().flow.pending.kind, 'verify');
    assert.equal(f.codex.sessions.length, 0);
    await capture('verify');
    await f.call('change.verify', { threadId: first, command, action: 'approveAndRun' });
    await page.visible('[data-flow-gate=approval]');
    await page.click('[data-flow-choice=deny]');
    await page.click('[data-flow-cancel]');
    assert.equal(current().flow.pending.prompt, '已核对变更吗？');
    await page.click('[data-flow-choice=proceed]');
    await page.click('[data-flow-decision=proceed]');
    await page.wait(() => document.querySelector('[data-flow-gate]')?.innerText.includes('继续交给复核者吗？'), '进入第二次人工确认');
    assert.equal(f.codex.sessions.length, 0);
    assert.equal(await page.evaluate(() => !!document.querySelector('[data-flow-decision=proceed]')), false);
    await page.click('[data-flow-choice=proceed]');
    await page.visible('[data-flow-decision=proceed]');
    await fit();
    await capture('confirm');
    await page.click('[data-flow-decision=proceed]');
    await page.visible('[data-run-state=completed]');
    const result = current();
    assert.equal(result.flow.trace.length, 5);
    assert.equal(f.codex.sessions.length, 1);
    assert.equal(f.app.orchestrator.getThread(result.threadId).effort, 'persistent');
    assert.deepEqual(f.codex.sessions[0].received, ['write:只复核，不改动文件']);
    await page.click('[data-flow-progress] summary');
    await page.visible('[data-flow-progress] [data-trigger-row]');
    await fit();
    assert.deepEqual(await page.evaluate(() =>
      [...document.querySelectorAll('[data-flow-progress] [data-trigger-row]')].map(a => a.textContent.split(' · ')[0])),
      ['Claude Code', 'Codex']);
    await page.evaluate(() => document.querySelector('[data-flow-progress]').scrollIntoView({ block: 'center' }));
    await capture('result');
    await page.click('[data-flow-progress] [data-trigger-row]');
    await until(() => page.evaluate(id => location.hash === '#/threads/' + id + '?from=triggers' &&
      !!document.querySelector('.m-thread__head'), first), '打开第一步而非最后一步的对话');
    await page.back();
    await until(() => page.evaluate(key => document.activeElement?.dataset.triggerRow === key &&
      !!document.querySelector('[data-flow-progress] details[open]'), result.id + '-0'), '回到工作流中的原步骤');
    await fit();
    await page.click('[data-trigger-switch]');
    await page.visible('[data-trigger-enabled=false]');
    assert.equal(clock.alarms.size, 0);
  } catch (err) {
    await capture('failed');
    throw err;
  } finally { await browser.close(); }
});

it('FR-ORG-09 停用时已投递的步骤保持执行中，完成后仅标记剩余步骤取消', async t => {
  const clock = new ManualClock();
  const f = await jobHost(t, { triggerClock: clock, staticDir });
  const { url } = await f.app.listen(0);
  const { trigger } = await f.call('trigger.save', { commandId: randomUUID(), rule: {
    name: '项目检查', driverId: 'claude', model: 'test-model', prompt: 'hang',
    environmentId: f.app.getStatus().environmentId, projectId: f.repo, precheckTimeoutMs: 1500,
    when: { kind: 'interval', minutes: 1, misfire: 'skip', maxCatchUp: 3 },
    steps: [{ kind: 'agent', driverId: 'codex', prompt: '请复核' }],
  } });
  await f.call('trigger.setEnabled', { id: trigger.id, expectedRevision: trigger.revision, enabled: true });
  clock.advance(minute);
  await until(() => f.claude.sessions[0]?.received.includes('write:hang'), '首步已发送');
  const profile = join(f.dir, 'browser');
  mkdirSync(profile);
  const browser = chrome(profile);
  const checkWidth = async page => assert.deepEqual(await page.evaluate(() =>
    [...document.querySelectorAll('html, .m-triggers__run, [data-flow-progress]')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName)), []);
  try {
    const page = await browser.page(url + '/#/settings?panel=triggers', true, { width: 320, height: 568 });
    await page.visible('[data-run-state=running]');
    await page.click('[data-trigger-switch]');
    await page.visible('[data-trigger-enabled=false]');
    await page.visible('[data-run-state=running] [data-flow-remainder]');
    assert.equal(await page.evaluate(() => document.querySelector('[data-flow-remainder]').innerText.includes('打开对话')), true);
    assert.deepEqual(f.claude.sessions[0].received, ['write:hang']);
    await checkWidth(page);
    await page.evaluate(() => document.querySelector('[data-flow-remainder]').scrollIntoView({ block: 'center' }));
    if (images) writeFileSync(join(images, 'remaining-320.png'), await page.screenshot());
    f.claude.sessions[0].finishTurn();
    await page.visible('[data-run-state=cancelled]');
    await page.click('[data-flow-progress] summary');
    await page.visible('[data-flow-progress] [data-trigger-row]');
    assert.equal(await page.evaluate(() => document.querySelector('.m-triggers__state').textContent), '后续步骤已取消');
    assert.equal(await page.evaluate(() => document.querySelector('.m-triggers__plan').innerText.includes('已完成')), true);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-flow-remainder], [data-flow-gate]').length), 0);
    await checkWidth(page);
    if (images) writeFileSync(join(images, 'remaining-completed-320.png'), await page.screenshot());
    const desktop = await browser.page(url + '/#/settings', false, { width: 1280, height: 840 });
    await choose(desktop, '.m-settings select:has(option[value="zh-CN"])', 'en');
    await desktop.click('[data-dest=triggers]');
    await desktop.wait(() => document.querySelector('[data-run-state=cancelled] .m-triggers__state')?.textContent ===
      'Remaining steps cancelled', '英文版区分完成和取消的步骤');
    await checkWidth(desktop);
    assert.equal(f.codex.sessions.length, 0);
    assert.equal(clock.alarms.size, 0);
  } finally { await browser.close(); }
});
