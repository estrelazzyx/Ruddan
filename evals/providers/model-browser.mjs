/**
 * FR-PRV-08、FR-THR-05、DP-4。真实 Web 和本机服务，驱动在内存记录收到的消息。
 * 仅使用测试目录内的路径映射，既不启动提供方程序，也不需要真实登录。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { it } from 'node:test';
import { createApp } from '../../apps/server/src/app.ts';
import { LazyShellPath } from '../../apps/server/src/discover.ts';
import { dispatch } from '../../apps/server/src/rpc.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { local } from '../../apps/server/test/provider-fixture.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const field = '.m-composer__textarea';
const picker = '[data-model-picker]:enabled';
const menu = 'dialog[data-model-menu][open]';
const search = menu + ' input[type=search]';
const arrow = '.m-composer__row button:enabled';
const snippet = '.message pre {\n  max-width: 100%;\n  overflow-x: auto;\n}';
const model = id => '[data-model-id="' + id + '"]';
const levels = id => '[data-model-levels="' + id + '"]';
const active = page => page.evaluate(() => document.querySelector('.m-picker__item[data-active=true] [data-model-id]')?.dataset.modelId);

function fakeDriver(id, packets) {
  const base = new FakeAdapter();
  return {
    id,
    capabilities: {
      ...base.capabilities, supportsModelSelection: id !== 'opencode', supportsResume: true,
      supportsTurnEffort: id === 'codex' || id === 'claude', supportsTurnModel: id === 'codex', supportsQueue: true,
    },
    startSession(input, emit) {
      const session = base.startSession(input, emit);
      const write = session.write.bind(session);
      session.write = (text, images, model, effort) => {
        packets.push({ id, model: model ?? input.model, effort, text });
        write(text, images);
      };
      return session;
    },
  };
}

async function fixture(t, home = false) {
  const folder = mkdtempSync(join(tmpdir(), 'marina-models-'));
  const dataDir = join(folder, 'host');
  const profile = join(folder, 'browser');
  mkdirSync(profile);
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'environment.json'), JSON.stringify({ id: randomUUID(), name: '本机' }));
  t.mock.method(LazyShellPath.prototype, 'get', async () => null);
  const packets = [];
  const knownBinaries = ['codex', 'claude', 'opencode'];
  const adapters = new Map(knownBinaries.map(name => [name, fakeDriver(name, packets)]));
  const terminal = fakeDriver('pty', packets);
  terminal.capabilities.output = 'terminal';
  adapters.set('pty', terminal);
  const app = createApp({ dataDir, staticDir, knownBinaries, idleReclaim: false, adapters });
  const call = (method, params) => dispatch(app.ctx, local, method, params);
  t.after(async () => {
    await app.close();
    await rm(folder, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 });
  });
  for (const binary of knownBinaries) await call('provider.setPath', { binary, expectedPath: null, path: process.execPath });
  const list = [
    ['Ruddan', '对话区与模型选择器', 'codex', 'gpt-6.1-sol'],
    ['Studio', '统一代码块的复制操作', 'claude', 'sonnet'],
    ['Ruddan', '补充离线恢复测试', 'codex', 'gpt-6.2-sol'],
    ['Notebook', '精简笔记导出流程', 'opencode'],
    ['Studio', '检查图标在深色模式下的对比度', 'codex', 'gpt-6-astra'],
    ['Docs', '梳理快速入门文档', 'claude', 'opus'],
    ['Ruddan', '验证项目切换时的草稿', 'opencode'],
  ];
  const threads = [];
  for (const [project, title, driverId, model] of list.toReversed()) {
    const projectRoot = join(folder, project);
    mkdirSync(projectRoot, { recursive: true });
    const { thread } = await call('thread.create', { projectRoot, driverId, command: [process.execPath], title,
      ...(model && { model }), ...(title === list[0][1] && { effort: 'medium' }) });
    threads.unshift(thread.id);
  }
  const id = threads[0];
  if (home) {
    mkdirSync(join(folder, 'Ruddan', '示例文件夹'));
    for (let i = 1; i <= 7; i++) mkdirSync(join(folder, 'Ruddan', 'Demo-' + i));
    const { url } = await app.listen(0);
    return { url: url + '/#/inbox', profile, packets, directory: realpathSync(join(folder, 'Ruddan')),
      review: () => app.orchestrator.commit(id, [], { state: 'idle', reason: 'turn:completed' }),
      list: () => app.orchestrator.listThreads(),
    };
  }
  app.orchestrator.commit(threads[3], [], { state: 'running', reason: 'turn:started' });
  app.orchestrator.commit(threads[5], [], { state: 'idle', reason: 'turn:completed' });
  app.orchestrator.commit(id, [
    { type: 'user.message', messageId: 'intro', text: '把模型选择放进输入框，长代码也要适配手机。', followUp: 'send' },
    { type: 'turn.started', turnId: 'one' },
    { type: 'tool.call', name: 'Read', callId: 'a', summary: 'Composer.tsx', input: null },
    { type: 'tool.result', callId: 'a', ok: true, summary: 'Composer.tsx', outputPreview: 'Composer', durationMs: 45 },
    { type: 'tool.call', name: 'Edit', callId: 'b', summary: 'MessageBody.css', input: null },
    { type: 'tool.result', callId: 'b', ok: true, summary: 'MessageBody.css', outputPreview: snippet, durationMs: 12 },
    { type: 'text.delta', text: '现在可以在输入框右下角切换**模型和推理强度**。长代码只在代码框内横向滚动。\n\n```css\n' + snippet + '\n```' },
    { type: 'turn.end', turnId: 'one', reason: 'completed' },
    { type: 'user.message', messageId: 'follow', text: '手机上怎么切换模型？', followUp: 'send' },
    { type: 'turn.started', turnId: 'two' },
    { type: 'text.delta', text: '点底部的模型名称，在弹出的列表里搜索。常用模型可以点星标，下次从收藏里直接选择。' },
    { type: 'turn.end', turnId: 'two', reason: 'completed' },
  ], { state: 'idle', reason: 'turn:completed' });
  const { url } = await app.listen(0);
  return { url: url + '/#/threads/' + id, profile, id, threads, packets, summary: () => app.orchestrator.getThread(id),
    holdPaths() {
      // 只暂停当前环境的路径响应，确保可以按提示出现前用户看到的坐标操作。
      const list = app.ctx.providerPaths.list.bind(app.ctx.providerPaths);
      let release;
      const gate = new Promise(done => { release = done; });
      let requested = false;
      t.mock.method(app.ctx.providerPaths, 'list', async (...args) => {
        requested = true;
        await gate;
        return list(...args);
      });
      return { release, requested: () => requested };
    },
  };
}

async function fits(page, width) {
  const overflow = await page.evaluate(() => {
    const selectors = ['html', '.m-app__main', '.m-threads', '.m-thread__head', '.m-thread__status-row',
      '.m-thread__conversation', '.m-transcript', '.m-composer', '.m-start', '.m-create__submit', '.m-create__toolbar',
      '.m-composer__toolbar', '.m-picker[open]', '.m-picker__items', '.m-sheet__body', '.m-switch-panel', '.m-create'];
    const errors = [...document.querySelectorAll(selectors.join(','))].filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className || el.tagName, el.scrollWidth, el.clientWidth]);
    for (const el of document.querySelectorAll('dialog[open]')) {
      const box = el.getBoundingClientRect();
      if (box.left < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 || box.top < -1) errors.push([el.className, box.toJSON()]);
      if (el.matches('.m-new-thread')) {
        const close = el.querySelector('.m-sheet__header button');
        const r = close.getBoundingClientRect();
        if (r.top < box.top - 1 || !close.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) {
          errors.push(['关闭新对话', r.top, box.top, el.scrollTop]);
        }
      }
    }
    return errors;
  });
  assert.deepEqual(overflow, [], width + 'px 页面和对话框应完整显示');
}
for (const width of [320, 375, 1440]) {
  it('DP-4 / FR-PRV-08 · ' + width + 'px 官方登录说明、模型菜单、推理强度、收藏、自定义 ID、切换确认及实际消息参数', async t => {
    const { url, profile, packets, summary, holdPaths } = await fixture(t);
    const browser = chrome(profile);
    const mobile = width < 760;
    const next = 'gpt-6.2-sol';
    const text = '继续优化手机端的对话布局。';
    try {
      const page = await browser.page(url, mobile, { width, height: width === 320 ? 568 : mobile ? 812 : 900 });
      const snapshot = async name => {
        await fits(page, width);
        if (process.env.MARINA_MODEL_IMAGES) {
          await writeFile(join(process.env.MARINA_MODEL_IMAGES, name + '-' + width + '.png'), await page.screenshot());
        }
      };
      const draft = () => page.evaluate(s => document.querySelector(s)?.value, field);
      const choose = async () => {
        await page.click(picker);
        await page.visible(search);
      };
      const closed = () => page.wait(() => !document.querySelector('dialog[data-model-menu][open]'), '模型菜单关闭');
      const sent = n => until(async () => n === packets.length && !await draft() && await page.evaluate(
        s => Boolean(document.querySelector(s)), picker), '收到第 ' + n + ' 条消息');
      const switchTheme = async theme => {
        await page.evaluate(theme => {
          localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'zh-CN', theme }));
          location.reload();
        }, theme);
        await until(() => page.evaluate(theme => document.documentElement.dataset.theme === theme &&
          document.documentElement.lang === 'zh-CN' && !!document.querySelector('.m-composer [data-model-picker]:enabled'), theme), '界面和模型按钮');
      };
      await page.visible(picker);
      await switchTheme('light');
      await page.visible('.m-msg--agent');
      assert.equal(await page.evaluate(() => document.querySelector('.m-msg--agent strong')?.textContent), '模型和推理强度');
      await page.click('.m-tool-group summary');
      await page.visible('.m-tool-group[open] .m-tool--done');
      assert.equal(await page.evaluate(() => document.querySelectorAll('.m-tool-group .m-tool--done').length), 2);
      await page.click('.m-tool-group summary');
      await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async text => { window.testCopy = text; },
      }, configurable: true }));
      await page.click('.m-code-block .m-copy');
      await page.visible('.m-code-block .m-copy[data-notice]');
      assert.equal(await page.evaluate(() => window.testCopy), snippet);
      await page.evaluate(() => {
        document.querySelector('.m-transcript').scrollTop = 1e7;
        navigator.clipboard.writeText = async () => { throw new Error('No clipboard'); };
      });
      await page.click('.m-msg--agent:last-of-type > .m-copy');
      await page.visible('.m-msg--agent > .m-copy[data-notice="请选中文字手动复制"]');
      await switchTheme('dark');
      await page.visible('.m-msg--agent');
      await snapshot('thread');
      await page.fill(field, text);
      await choose();
      await page.click('[data-switch-open]');
      await page.visible('[data-switch-history]');
      assert.equal(await page.evaluate(() => document.querySelector('[data-switch-history]').value), 'fresh');
      await page.click('.m-switch__target [data-model-picker]');
      await page.visible('[data-model-tab=claude]');
      await page.press('Escape');
      await closed();
      await page.visible('[data-switch-history]');
      await page.click('[data-switch-close]');
      assert.equal(await draft(), text);
      await choose();
      await page.visible('[data-model-tab=claude]');
      assert.equal(await active(page), 'gpt-6.1-sol');
      await snapshot('models');
      await page.click('[data-model-help]');
      await page.visible('.m-picker__help');
      assert.deepEqual(await page.evaluate(() => {
        const pane = document.querySelector('.m-picker__help');
        return [pane.textContent.includes('官方程序完成登录'), pane.textContent.includes('智能体账号'),
          pane.querySelectorAll('input,form,textarea,[contenteditable],iframe').length];
      }), [true, true, 0], '登录说明无模型账号输入或嵌入网页登录');
      await snapshot('help');
      await page.press('Escape');
      await page.visible(search);
      assert.equal(await active(page), 'gpt-6.1-sol');
      assert.equal(await draft(), text);
      assert.equal(packets.length, 0);
      await page.click('[data-model-star="' + next + '"]');
      await page.click('[data-model-tab=favorites]');
      await page.visible(model(next));
      await page.click(levels(next));
      await page.visible('[data-effort=high]');
      await snapshot('effort');
      if (mobile) await page.click('[data-effort=high]');
      else {
        await page.press('ArrowDown');
        await page.press('ArrowDown');
        assert.equal(await page.evaluate(() => document.activeElement.dataset.effort), 'high');
        await page.press('Enter');
      }
      await closed();
      assert.equal(await draft(), text);
      assert.equal(summary().model, 'gpt-6.1-sol', '菜单选择不能提前改动线程');
      assert.equal(await page.evaluate(s => document.querySelector(s).textContent.includes('高'), picker), true);
      await snapshot('chosen');
      await page.click(arrow);
      await sent(1);
      assert.deepEqual(packets[0], { id: 'codex', text, model: next, effort: 'high' });
      assert.equal(summary().model, next);
      assert.equal(summary().effort, 'high');
      await page.visible('.m-msg--user .m-msg__context');
      assert.equal(await page.evaluate(() => document.querySelector('.m-msg--user .m-msg__context')?.textContent), 'GPT-6.2 Sol · 高');
      assert.equal(await page.evaluate(s => document.querySelector(s).textContent, picker), 'GPT-6.2 Sol高',
        '收到确认后不能恢复上一模型');
      await page.fill(field, '继续 @gpt-5.5');
      await page.visible('[data-mention-kind=model]');
      await snapshot('mention');
      if (mobile) await page.click('[data-mention-kind=model]');
      else { await page.press('ArrowDown'); await page.press('Enter'); }
      await page.visible('.m-composer__reset');
      assert.equal(await draft(), '继续 ');
      assert.equal(packets.length, 1, '选择补全项不发消息');
      await page.click('.m-composer__reset');
      await page.fill(field, '@统一代码块');
      await page.click('[data-mention-kind=thread][title="统一代码块的复制操作"]');
      await page.visible('.m-context-chips button');
      assert.equal(await draft(), '继续 ');
      await page.click('.m-context-chips button');
      await page.click(arrow);
      await sent(2);
      assert.deepEqual(packets[1], { id: 'codex', text: '继续', model: next, effort: 'high' });
      await switchTheme('light');
      await page.fill(field, '这段草稿要保留');
      await choose();
      await page.click('[data-model-tab=favorites]');
      await page.visible(model(next));
      await page.click('[data-model-tab=claude]');
      await page.visible(model('sonnet'));
      await snapshot('claude-versions');
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-model-kind="version"] [data-model-id]')]
        .map(el => [el.dataset.modelId, el.querySelector('small')?.innerText])), [
        'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
      ].map(id => [id, id]));
      const pinned = 'claude-sonnet-5-6';
      await page.click(levels(pinned));
      await page.click('[data-effort=high]');
      await page.visible('[data-switch-selected=transfer]');
      await page.visible('[data-model-picker][data-current-effort=high]');
      assert.equal(await page.evaluate(() => document.querySelector('dialog[open]')), null, '直接选目标后不打断输入');
      assert.equal(await page.evaluate(() => document.querySelector('.m-composer [data-model-picker]').dataset.model), pinned);
      assert.equal(packets.length, 2, '选择模型不得提早把上下文发给其他程序');
      await snapshot('switch-inline');
      await page.click('[data-switch-clear]');
      assert.equal(await draft(), '这段草稿要保留');
      await choose();
      await page.click('[data-model-tab=claude]');
      await page.visible(model('sonnet'));
      assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-model-levels]')].map(el =>
        el.dataset.modelLevels)), ['', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
        'sonnet', 'opus', 'haiku', 'fable']);
      await page.click(model('sonnet'));
      await page.visible('[data-switch-selected=transfer]');
      assert.equal(await draft(), '这段草稿要保留');
      await page.click('[data-switch-edit]');
      await page.visible('[data-switch-check]:enabled');
      assert.equal(await page.evaluate(() => document.querySelector('.m-switch__target [data-model-picker]').dataset.model), 'sonnet');
      const shown = () => page.evaluate(() => [...document.querySelectorAll('.m-switch :is(select,input)')]
        .filter(el => el.getClientRects().length).map(el => el.getAttributeNames().find(k => k.startsWith('data-switch-'))));
      assert.deepEqual(await shown(), ['data-switch-history'], '已选好目标，只询问是否带上历史');
      await snapshot('before-switch');
      await page.click('[data-switch-adjust]');
      await page.visible('[data-switch-budget]');
      assert.ok((await shown()).includes('data-switch-budget'));
      await page.click('[data-switch-adjust]');
      assert.deepEqual(await shown(), ['data-switch-history']);
      await page.click('[data-switch-check]');
      await page.visible('[data-switch-review=transfer]');
      assert.deepEqual(await shown(), [], '核对时只显示选中的设置，不要求重复填写');
      await page.visible('[data-switch-excerpt]');
      assert.match(await page.evaluate(() => document.querySelector('.m-switch__destination').innerText), /Claude Sonnet/);
      await snapshot('preview');
      await page.click('[data-switch-close]');
      await page.click('[data-switch-clear]');
      assert.equal(await draft(), '这段草稿要保留');
      assert.equal(packets.length, 2);
      assert.equal(summary().driverId, 'codex');
      await choose();
      await page.fill(search, 'gpt-6.3');
      await page.visible(model('gpt-6.3-astra'));
      await page.press('Escape');
      await closed();
      assert.equal(await draft(), '这段草稿要保留');
      await choose();
      const custom = 'team/agent-x:stable';
      await page.fill(search, custom);
      await page.visible(model(custom));
      await page.press('Enter');
      await closed();
      assert.equal(packets.length, 2, 'Enter 在菜单内选模型，不触发发送');
      await page.click(arrow);
      await sent(3);
      assert.deepEqual(packets[2], { id: 'codex', text: '这段草稿要保留', model: custom, effort: undefined });

      await page.click('.m-app__link[href="#/threads"]');
      await page.visible('.m-threads__row');
      await snapshot('threads');
      await page.click('.m-threads [data-filter=working]');
      await page.wait(() => document.querySelectorAll('.m-threads__row').length === 1, '进行中筛选');
      await page.click('.m-threads [data-filter=allThreads]');
      await page.wait(() => document.querySelectorAll('.m-threads__row').length === 7, '恢复全部');
      const newChat = '.m-app__new, .m-threads .m-page-head__side button';
      assert.equal(await page.evaluate(s => [...document.querySelectorAll(s)].filter(el => el.getClientRects().length).length,
        newChat), 1, '桌面与手机在对话列表各保留一个通用新建入口');
      await page.click(newChat);
      const firstMessage = '.m-create textarea[rows="3"]';
      await page.fill(firstMessage, '按项目整理搜索结果，保留最近使用的筛选条件。');
      await choose();
      await page.click(levels('gpt-5.5'));
      await page.click('[data-effort=xhigh]');
      await closed();
      assert.equal(await page.evaluate(s => document.querySelector(s)?.value, firstMessage), '按项目整理搜索结果，保留最近使用的筛选条件。');
      assert.equal(packets.length, 3);
      await snapshot('create');
      const pending = holdPaths();
      const controls = (scroll = false) => page.evaluate(async scroll => {
        const button = document.querySelector('[data-open-terminal]');
        if (scroll) button.scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise(frame => requestAnimationFrame(() => requestAnimationFrame(frame)));
        const rect = el => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return [x, y, width, height];
        };
        return { terminal: rect(button), args: rect(document.querySelector('.m-create__options textarea')),
          submit: rect(document.querySelector('.m-create button[type=submit]')) };
      }, scroll);
      let before;
      try {
        await page.click('.m-create__advanced > summary');
        await until(pending.requested, '按需读取程序路径');
        before = await controls(true);
      } finally { pending.release(); }
      const [x, y, w, h] = before.terminal;
      await page.visible('.m-create__options [role=status] code');
      assert.deepEqual(await controls(), before, '路径提示不能移动终端、参数和发送控件');
      if (mobile) await page.tap(x + w / 2, y + h / 2);
      else await page.click('[data-open-terminal]');
      await page.visible('[data-return-chat]');
      assert.equal(await page.evaluate(s => document.querySelector(s)?.value, firstMessage), '', '不会把草稿作为命令');
      assert.equal(await page.evaluate(() => !!document.querySelector('.m-create [data-model-picker]')), false);
      await page.fill(firstMessage, 'echo separate');
      await page.click('[data-return-chat]');
      await page.visible('.m-create [data-model-picker][data-model="gpt-5.5"]');
      assert.equal(await page.evaluate(s => document.querySelector(s)?.value, firstMessage),
        '按项目整理搜索结果，保留最近使用的筛选条件。', '终端命令留在自己的输入框');
      await page.click('.m-create__advanced > summary');
      const pathToggle = '.m-create__program-path > summary';
      await page.visible(pathToggle);
      await snapshot('program');
      await page.click(pathToggle);
      const fullPath = '.m-create__program-path[open] p code';
      await page.visible(fullPath);
      assert.equal(await page.evaluate(s => document.querySelector(s).textContent, fullPath), process.execPath,
        '程序路径收起时省略开头，打开时可查看完整值');
      await snapshot('program-expanded');
      await page.click(pathToggle);
      await page.wait(() => !document.querySelector('.m-create__program-path[open]'), '收起程序路径');
      assert.equal(packets.length, 3);
      await page.click('.m-create button[type=submit]:enabled');
      await page.visible(field);
      await sent(4);
      assert.deepEqual(packets[3], { id: 'codex', text: '按项目整理搜索结果，保留最近使用的筛选条件。', model: 'gpt-5.5', effort: 'xhigh' });
    } finally { await browser.close(); }
  });
}
for (const width of [320, 375, 709, 1440]) {
  it('FR-INB-01 / FR-PRV-08 · ' + width + 'px 空收件箱快速对话，选择模型后有新待办也不丢草稿', async t => {
    const f = await fixture(t, true);
    const browser = chrome(f.profile);
    const mobile = width < 760;
    const input = '.m-start .m-create__body textarea';
    const text = '汇总本周的项目进度和待确认事项。';
    const next = 'gpt-6.2-sol';
    try {
      const page = await browser.page(f.url, mobile, { width, height: width === 320 ? 568 : width === 709 ? 712 : mobile ? 812 : 900 });
      const snapshot = async name => {
        await fits(page, width);
        if (process.env.MARINA_MODEL_IMAGES) {
          await writeFile(join(process.env.MARINA_MODEL_IMAGES, name + '-' + width + '.png'), await page.screenshot());
        }
      };
      await page.visible(input);
      const initialDocument = await page.evaluate(() => performance.timeOrigin);
      await page.evaluate(theme => {
        localStorage.setItem('marina.device.v1', JSON.stringify({ locale: 'zh-CN', theme }));
        location.reload();
      }, width === 375 ? 'light' : 'dark');
      await until(() => page.evaluate(previous => performance.timeOrigin !== previous &&
        document.documentElement.lang === 'zh-CN' && !!document.querySelector('.m-start [data-model-picker]:enabled')
        && !!document.querySelector('.m-start-folder')?.title, initialDocument), '本机快速对话重载就绪');
      const controls = () => page.evaluate(() => {
        const nodes = ['.m-start-folder', '.m-start .m-start__toggle', '.m-start [data-model-picker]', '.m-start [data-work-mode]', '.m-start-send']
          .map(selector => document.querySelector(selector));
        return nodes.every(el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 36 && r.height >= 32 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        });
      });
      assert.equal(await controls(), true, '首页的目录、工作方式、模型、权限与发送控件独立且无遮挡');
      assert.deepEqual(await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('.m-inbox :is(button, a, summary, select)')]
          .filter(el => el.getClientRects().length);
        return [buttons.length, document.querySelectorAll('.m-inbox .m-chip').length,
          document.querySelector('.m-start-send').innerText.trim(), document.querySelector('.m-start-send').disabled];
      }), [5, 0, '发送', true], '没有待办时只显示五个任务控件');
      await snapshot('home');
      await page.click('.m-start__toggle');
      await page.visible('.m-start .m-mode select');
      assert.equal(await page.evaluate(() => {
        const el = document.querySelector('.m-start .m-mode select');
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), true, '展开后可直接改权限');
      await page.press('Escape');
      await page.wait(() => !document.querySelector('.m-start .m-mode select'), '关闭权限面板');
      assert.equal(await controls(), true);
      await page.click('.m-start-folder');
      await page.visible('.m-start .m-create__project select');
      const path = '.m-start input[placeholder="/path/to/project"]';
      await page.evaluate(s => document.querySelector(s).select(), path);
      await page.fill(path, f.directory);
      assert.equal(await page.evaluate(s => document.querySelector(s).value, path), f.directory);
      const browse = '.m-start [data-browse-folder]';
      const row = '.m-folder-picker[open] .m-folder-picker__list button';
      await page.click(browse);
      await page.visible(row);
      await page.press('Escape');
      await page.visible(browse);
      await page.click(browse);
      await page.fill('.m-folder-picker[open] input', '示例');
      await page.wait(() => document.querySelectorAll('.m-folder-picker__list button').length === 1 &&
        document.activeElement?.matches('.m-folder-picker input'), '过滤只保留匹配目录，输入焦点仍在');
      assert.equal(await page.evaluate(s => document.querySelector(s).innerText.includes('示例文件夹'), row), true);
      await page.click(row);
      await page.wait(() => document.querySelector('.m-folder-picker code')?.textContent.endsWith('示例文件夹') &&
        !!document.querySelector('.m-folder-picker [data-pick-folder]:enabled'), '进入子目录');
      const pathSummary = '.m-folder-picker__path summary';
      assert.equal(await page.evaluate(() => document.querySelector('.m-folder-picker__path bdi').textContent), '示例文件夹');
      await snapshot('folder');
      await page.click(pathSummary);
      await page.visible('.m-folder-picker__path[open] code');
      assert.equal(await page.evaluate(() => document.querySelector('.m-folder-picker code').textContent), join(f.directory, '示例文件夹'));
      await page.click(pathSummary);
      await page.click('.m-folder-picker .m-welcome__actions button:nth-child(2)');
      await page.visible(row);
      await page.click('.m-folder-picker [data-pick-folder]:enabled');
      await page.wait(() => !document.querySelector('.m-folder-picker[open], .m-start .m-create__project'), '选中后返回输入框');
      assert.equal(await page.evaluate(() => document.querySelector('.m-start-folder').title), f.directory);
      assert.equal(f.list().length, 7, '选择文件夹不会提交');
      await page.fill(input, text);
      await page.click('.m-start ' + picker);
      await page.visible(search);
      assert.equal(await page.evaluate(() => !!document.querySelector('[data-model-tab=pty]')), false);
      await snapshot('home-models');
      await page.click(levels(next));
      await page.click('[data-effort=high]');
      await page.wait(() => !document.querySelector('dialog[open]'), '模型菜单关闭');
      assert.equal(f.packets.length, 0);
      assert.equal(f.list().length, 7);
      f.review();
      await page.visible('.m-inbox__card');
      assert.equal(await page.evaluate(s => document.querySelector(s)?.value, input), text);
      assert.equal(await page.evaluate(() => document.querySelector('.m-start [data-model-picker]').innerText.includes('高')), true);
      assert.equal(await page.evaluate(() => !!document.querySelector('.m-inbox-compose, .m-inbox .m-chips')), false,
        '单类待办不重复展示全部筛选和新建按钮');
      await snapshot('home-pending');
      await page.click('.m-start__fold');
      assert.equal(await page.evaluate(s => !document.querySelector(s)?.getClientRects().length, input), true);
      await page.click('.m-start__fold');
      assert.equal(await page.evaluate(s => document.querySelector(s)?.value, input), text);
      if (mobile) await page.click('.m-start-send:enabled');
      else {
        await page.click(input);
        await page.press('Enter');
      }
      await page.visible(field);
      await until(() => f.packets.length === 1, '从空收件箱发送第一条');
      assert.deepEqual(f.packets, [{ id: 'codex', text, model: next, effort: 'high' }]);
      assert.equal(f.list().length, 8);
      assert.equal(f.list().filter(thread => !thread.projectId && thread.cwd === f.directory).length, 1);
    } finally { await browser.close(); }
  });
}

for (const width of [320, 1280]) {
  it('FR-PRV-08 · ' + width + 'px Claude 从新对话到同一会话改推理强度，刷新、还原和跨厂商互不串值', async t => {
    const f = await fixture(t, true);
    const browser = chrome(f.profile);
    const pinned = width === 320 ? 'claude-opus-5-5' : 'claude-sonnet-5-6';
    try {
      const p = await browser.page(f.url, width === 320, { width, height: width === 320 ? 568 : 810 });
      const snapshot = async name => {
        await fits(p, width);
        if (process.env.MARINA_MODEL_IMAGES) {
          await writeFile(join(process.env.MARINA_MODEL_IMAGES, name + '-' + width + '.png'), await p.screenshot());
        }
      };
      const input = '.m-start .m-create__body textarea';
      await p.visible(input);
      await p.fill(input, '同一个需求，先收集情况');
      await p.click(picker);
      await p.click('[data-model-tab=claude]');
      await p.visible(levels(''));
      await snapshot('claude-menu');
      if (width === 320) {
        await p.visible(model(pinned));
        await p.fill(search,'opus5.5');
        assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('[data-model-id]')].map(a=>a.dataset.modelId)), [pinned]);
      }
      await p.click(levels(pinned));
      await p.visible('[data-effort=max]');
      await snapshot('claude-levels');
      assert.deepEqual(await p.evaluate(() => [...document.querySelectorAll('button[data-effort]')].map(x=>x.dataset.effort)),
        ['default', 'low', 'medium', 'high', 'xhigh', 'max']);
      await p.click('[data-effort=low]');
      await p.visible('.m-start [data-current-effort=low]');
      assert.equal(await p.evaluate(s => document.querySelector(s).value, input), '同一个需求，先收集情况');
      await p.click('.m-start-send:enabled');
      await p.visible('.m-composer [data-current-effort=low]');
      assert.equal(f.packets.length,1);
      assert.deepEqual(f.packets[0], {id:'claude',text:'同一个需求，先收集情况',model:pinned,effort:'low'});
      const threadHash = await p.evaluate(() => location.hash);
      const current = () => f.list().find(t => '#/threads/' + t.id === threadHash);
      assert.equal(current().effort, 'low');
      for (const [i,level] of ['max','default','xhigh'].entries()) {
        const note = '只发给当前 Claude ' + i;
        await p.fill(field, note);
        await p.click(picker);
        await p.click(levels(pinned));
        await p.visible('[data-effort=max]');
        const last = await p.evaluate(() => document.querySelector('button[data-effort][aria-pressed=true]')?.dataset.effort);
        assert.equal(last, ['low','max','default'][i]);
        await p.click('[data-effort=' + level + ']');
        await p.visible(arrow);
        assert.equal(await p.evaluate(() => !!document.querySelector('dialog[open], [data-switch-selected]')), false);
        assert.equal(await p.evaluate(s => document.querySelector(s).value, field), note);
        assert.equal(f.packets.length, i + 1);
        assert.equal(current().effort, ['low','max',undefined][i]);
        if (!i) await snapshot('claude-current');
        await p.click(arrow);
        await until(() => f.packets.length === i+2, '仅显式发送');
        const effort = level === 'default' ? undefined : level;
        assert.deepEqual(f.packets[i+1], { id: 'claude', model: pinned, effort, text: note });
        assert.equal(current().effort, effort);
        assert.equal(await p.evaluate(() => location.hash), threadHash);
        const before = await p.evaluate(() => performance.timeOrigin);
        await p.evaluate(() => location.reload());
        await until(() => p.evaluate((old,value) => performance.timeOrigin !== old &&
          document.querySelector('.m-composer [data-model-picker]:enabled')?.dataset.currentEffort === value,
        before, effort ?? ''), '刷新后保留本对话的强度');
      }
      await p.click(picker);
      await p.click('[data-model-tab=codex]');
      await p.click(levels('gpt-5.5'));
      assert.equal(await p.evaluate(() => !!document.querySelector('button[data-effort][aria-pressed=true]')),false);
      assert.equal(await p.evaluate(() => !!document.querySelector('button[data-effort=max]')),false);
      assert.equal(f.packets.length,4);
    } finally { await browser.close(); }
  });
}
