// FR-TRM-04 宽屏在同一窗口保留对话和终端，真实 Shell 限于本轮临时工作目录。
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from '../../tests/e2e/chrome.mjs';

const button = '.m-thread__actions > button:is([title="终端"],[title="Terminal"])';
const details = '.m-thread__actions > button:is([title="对话详情"],[title="Thread details"])';
const prompt = '.m-composer__textarea';
const shell = '[data-terminal-dock] .m-user-terminal .xterm-helper-textarea';
const handle = '[data-terminal-dock] [role=separator]';
const geometry = () => {
  const box = query => document.querySelector(query).getBoundingClientRect();
  const term = box('[data-terminal-dock]'), chat = box('.m-thread__conversation');
  const rows = document.querySelector('.m-terminal-dock .xterm-rows').childElementCount;
  const cols = document.querySelector('.m-terminal-dock .xterm-rows > div').textContent.length;
  return { dockWidth: Math.round(term.width), chatWidth: Math.round(chat.width), rows, cols,
    side: term.left >= chat.right && term.bottom <= innerHeight && !document.querySelector('dialog[open]'),
    fits: document.documentElement.scrollWidth <= innerWidth && ['.m-thread__conversation','.m-composer__toolbar',
      '.m-terminal-dock__body','.m-user-terminal__tools'].every(q => {
        const e = document.querySelector(q);
        return !e || e.scrollWidth <= e.clientWidth+1;
      }) };
};
const shot = async (page, name) => {
  if (process.env.MARINA_TERMINAL_IMAGES) {
    writeFileSync(join(process.env.MARINA_TERMINAL_IMAGES, name + '.png'), await page.screenshot());
  }
};

export async function checkDock({ admin, browser, directory, local }) {
  const cwd = realpathSync(directory) + '/workspace';
  mkdirSync(cwd);
  const { thread } = await admin.call('thread.create', {
    title: '整理项目目录', cwd, driverId: 'claude', command: [process.execPath], model: 'claude-opus-5-5', effort: 'xhigh',
  });
  const threadId = thread.id;
  const list = async () => (await admin.call('terminal.list', { threadId })).users.filter(s => s.record.endedAt === null).map(s => s.record.id);
  const result = [];
  for (const width of [1280, 920, 820]) {
    const page = await browser.page(local.url + '/#/threads/' + threadId, false, { width, height: width <= 920 ? 600 : 810 });
    await page.visible(prompt);
    await page.visible(button);
    const message = '整理一下这个项目的目录，先说明你的建议。';
    await page.fill(prompt, message);
    assert.deepEqual(await list(), []);
    await page.click(button);
    await page.visible(shell);
    await page.wait(() => document.activeElement?.classList.contains('xterm-helper-textarea'), '打开后可直接输入命令');
    await page.fill(shell, 'export NOTE=46; echo $((NOTE+21))');
    await page.press('Enter');
    await until(() => page.evaluate(() => Array.from(document.querySelectorAll('.m-terminal-dock .xterm-rows > div'))
      .some(e => e.innerText.trim() === '67')), '侧栏运行真实 Shell，保留变量');
    const ids = await list();
    assert.equal(ids.length, 1);
    await page.click(prompt);
    assert.equal(await page.evaluate(q => document.activeElement === document.querySelector(q) && document.activeElement.value, prompt), message);
    const initial = await page.evaluate(geometry);
    await shot(page, 'terminal-' + width);
    assert.equal(await page.evaluate(() => {
      const name = document.querySelector('[data-model-picker] .m-model-button__name');
      return name.innerText.includes('Opus 5.5') && name.scrollWidth <= name.clientWidth + 1;
    }), true, '同时看到具体型号和强度');
    assert.ok(initial.side && initial.fits && initial.rows >= 8, JSON.stringify(initial));
    await page.click(handle);
    await page.press('ArrowLeft');
    const resized = await page.evaluate(geometry);
    assert.ok(resized.dockWidth > initial.dockWidth && resized.fits && resized.side, JSON.stringify(resized));
    await page.drag(handle, prompt);
    const moved = await page.evaluate(geometry);
    assert.ok(moved.dockWidth >= resized.dockWidth && moved.fits && moved.side, JSON.stringify(moved));
    if (width === 1280) {
      await page.click('[data-new-shell]');
      await page.wait(() => document.querySelector('.m-user-terminal__tools select')?.options.length === 2, '第二个终端已打开');
      const other = (await list()).find(id => id !== ids[0]);
      assert.ok(other);
      ids.push(other);
      assert.equal(await page.evaluate(() => document.querySelector('.m-user-terminal__tools select').value), other);
      await page.evaluate(id => {
        const select = document.querySelector('.m-user-terminal__tools select');
        select.value = id;
        select.dispatchEvent(new Event('change', {bubbles:true}));
      }, ids[0]);
      await until(() => page.evaluate(() => [...document.querySelectorAll('.m-user-terminal .xterm-rows > div')].some(e => e.innerText.trim() === '67')), '手动选择第一个终端');
    }
    await page.click(details);
    await page.visible(width >= 920 ? '.m-inspector:not([hidden])' : 'dialog[open] .m-inspector__body');
    if (width < 920) await page.press('Escape');
    assert.equal(await page.evaluate(() => !!document.querySelector('[data-terminal-dock]')), false);
    await page.click(button);
    await page.visible(shell);
    assert.equal(await page.evaluate(() => document.querySelector('.m-user-terminal__tools select').value), ids[0],
      '从详情切回时不能切换到另一个正在运行的 Shell');
    await page.wait(() => document.activeElement?.classList.contains('xterm-helper-textarea'), '重新接回之前选中的 Shell');
    await page.fill(shell, 'echo $((NOTE+35))');
    await page.press('Enter');
    await until(() => page.evaluate(() => [...document.querySelectorAll('.m-user-terminal .xterm-rows > div')].some(e => e.innerText.trim() === '81')), '切回原 Shell');
    assert.deepEqual(await list(), ids);
    await page.click('[data-hide-terminal]');
    if (width >= 920) await page.visible('.m-inspector:not([hidden])');
    assert.equal(await page.evaluate(q => document.querySelector(q).value, prompt), message);
    assert.deepEqual(await list(), ids);
    for (const terminalId of ids) await admin.call('terminal.close', { terminalId });
    await until(async () => !(await list()).length, '显式结束本次临时 Shell');
    await page.evaluate(() => localStorage.removeItem('ruddan.terminal.width'));
    result.push({ width, initial, moved, sameShell: true, activeShells: ids.length, preservedDraft: true });
  }
  return result;
}
