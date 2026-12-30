// FR-RMT-01。同一操作在配对手机与本机桌面上都必须可达，使用临时 Git 项目和真实服务。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { write } from '../../apps/server/src/workspace/test-helpers.ts';
import { until } from './chrome.mjs';
import { withMobileHost } from './mobile-host.mjs';
import { delayedFirstReceipt, lostFirstReceipt } from './first-message.mjs';
import { linkedDrafts } from './linked-drafts.mjs';
import { area, send, list, name, title, otherDraft, prepare, newProjectThread, retryInboxForm } from './thread-project.mjs';

const first = '首条消息，检查项目目录。';
const draft = '  保留这段文字，暂不发送。\n第二行检查换行与末尾空格。  ';
const row = hash => '.m-threads__row[href="' + hash + '"]';
const value = page => page.evaluate(s => document.querySelector(s)?.value, area);
const ready = async page => {
  try {
    await page.visible(area + ':enabled');
    await page.visible('.m-transcript__wrap[data-sync="live"]');
  } catch (error) {
    const state = await page.evaluate(s => ({
      loaded: document.readyState, detailRoute: location.hash.startsWith('#/threads/'),
      pairing: !!document.querySelector('.m-join input[type=password]'),
      connecting: !!document.querySelector('.m-join [role=status]'), thread: !!document.querySelector('.m-thread'),
      editor: document.querySelector(s)?.disabled ?? 'absent',
      sync: document.querySelector('.m-transcript__wrap')?.dataset.sync,
      error: !!document.querySelector('.m-error,[role=alert]'),
    }), area);
    throw new Error('线程未就绪 ' + JSON.stringify(state), { cause: error });
  }
};

async function checkLayout(view, section, label, focus = section) {
  const { page, width, screenshots } = view;
  await page.visible(section);
  const dimensions = await page.evaluate(s => {
    const root = document.documentElement;
    const el = document.querySelector(s);
    return [innerWidth, root.clientWidth, root.scrollWidth, el.clientWidth, el.scrollWidth];
  }, section);
  assert.deepEqual(dimensions.slice(0, 3), [width, width, width], label + ' 页面宽度');
  assert.ok(dimensions[4] <= dimensions[3] + 1, label + ' 内容横向溢出 ' + dimensions.join('/'));
  if (screenshots) {
    await page.evaluate(async s => {
      document.querySelector(s).scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, focus);
    writeFileSync(join(screenshots, width + '-' + label + '.png'), await page.screenshot());
  }
}

async function navigateByProject(view, hash) {
  const { page } = view;
  await page.evaluate(() => history.back());
  await page.visible(row(hash));
  assert.equal(await page.evaluate(() => location.hash), '#/threads', '创建后返回应回列表');
  assert.equal(await page.evaluate(() => !!document.querySelector('dialog[open]')), false);
  await checkLayout(view, '.m-threads', 'list', row(hash));
  await page.click('.m-app__palette');
  await page.click('.m-palette [role=combobox]');
  await page.compose('haigangyangli', '海港样例');
  await until(() => page.evaluate(t => {
    const all = document.querySelectorAll('.m-palette__option');
    return all.length === 1 && all[0].textContent.includes(t);
  }, title), '以中文项目名定位唯一线程');
  await checkLayout(view, '.m-palette', 'search');
  if (view.mobile) await page.click('.m-palette__option');
  else await page.press('Enter');
  await ready(page);
  assert.equal(await page.evaluate(() => location.hash), hash);
  assert.equal(await value(page), '', '已确认的首条消息不留草稿');
}

async function sendLongMessage(view, session) {
  const { page, mobile } = view;
  await page.click(area);
  await page.compose('zhongwen', '中文');
  // 覆盖组字期间，以及部分输入法已经结束组字但仍发出 229 的最后一次确认键。
  const intercepted = await page.evaluate(s => [true, false].map(isComposing => {
    const key = new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'Enter', keyCode: isComposing ? 13 : 229, isComposing,
    });
    document.querySelector(s).dispatchEvent(key);
    return key.defaultPrevented;
  }), area);
  assert.deepEqual(intercepted, [false, false], '输入法确认字词不能触发发送');
  const body = '\n' + '中文长段落🚢code_example'.repeat(80);
  await page.fill(area, body);
  await page.press('Enter', { shift: !mobile });
  await page.fill(area, '最后一行');
  const message = '中文' + body + '\n最后一行';
  assert.equal(await value(page), message);
  assert.deepEqual(session.received, ['write:' + first]);
  await checkLayout(view, '.m-composer', 'input');
  if (mobile) await page.click(send);
  else await page.press('Enter');
  await until(async () => (await value(page)) === '' && session.received.length >= 2, '长消息确认');
  assert.deepEqual(session.received, ['write:' + first, 'write:' + message]);
  return message;
}

async function reviewAndReturn(view, hash) {
  const { page, project } = view;
  await page.fill(area, draft);
  await page.click('.m-context > button[aria-expanded=false]');
  await page.click('.m-context__menu button[title="临时对照线程"]');
  const hasReference = () => page.evaluate(() => !!document.querySelector('.m-context-chips button[title="临时对照线程"]'));
  assert.equal(await hasReference(), true);
  write(join(project, 'src/a.js'), 'console.log("trace-parity-check")\n');
  await page.click('.m-thread__head a[href^="#/review/"]');
  await page.wait(() => document.querySelector('.m-review__diff')?.textContent.includes('trace-parity-check'), '打开实际 Git 差异');
  await checkLayout(view, '.m-review', 'review', '.m-review__diff');
  if (view.width === 375) await page.evaluate(() => history.back());
  else await page.click('.m-review > a[href="' + hash + '"]');
  await ready(page);
  assert.equal(await page.evaluate(() => location.hash), hash);
  assert.equal(await value(page), draft, '查看变更返回时应逐字恢复未发送草稿');
  assert.equal(await hasReference(), false, '引用需要用户重新选择');
  await checkLayout(view, '.m-thread', 'returned', '.m-composer');
}

async function verifyDraftIsolation(view, hash, session, message) {
  const { page, other } = view;
  const reopen = async to => {
    await page.click(list);
    await page.click(row(to));
    await ready(page);
    assert.equal(await page.evaluate(() => location.hash), to);
  };
  await reopen('#/threads/' + other);
  assert.equal(await value(page), view.mobile ? '' : otherDraft, '加载表单和切换线程不能覆盖其他草稿');
  if (view.mobile) await page.fill(area, otherDraft);
  await reopen(hash);
  assert.equal(await value(page), draft);
  assert.equal(await page.evaluate(() => [sessionStorage, localStorage].some(store =>
    Object.values(store).some(item => item.includes('保留这段文字') || item.includes('对照线程独有')))), false);
  assert.equal(session.received.length, 2);
  await page.click(send);
  await until(async () => (await value(page)) === '' && session.received.length >= 3, '提交恢复的草稿');
  assert.deepEqual(session.received, ['write:' + first, 'write:' + message, 'write:' + draft.trim()]);
  await reopen(hash);
  assert.equal(await value(page), '', '发送成功后再次打开应清空');
  await reopen('#/threads/' + other);
  assert.equal(await value(page), otherDraft);
  const origin = await page.evaluate(() => performance.timeOrigin);
  await page.evaluate(() => location.reload());
  await until(() => page.evaluate(start => performance.timeOrigin !== start, origin), '刷新打开新页面');
  await ready(page);
  assert.equal(await value(page), '', '关闭或刷新页面后不保留内存草稿');
}

// 新建弹窗中再打开模型菜单。仅用测试驱动，不接入外部模型。
async function checkModelPicker(view) {
  const { page, mobile } = view;
  const trigger = '.m-create [data-model-picker]';
  const menu = 'dialog[data-model-menu][open]';
  const selected = menu + ' [data-model-id=""][aria-pressed=true]';
  await page.click(trigger);
  await page.visible(selected);
  await checkLayout(view, menu, 'models');
  const inside = await page.evaluate(s => {
    const r = document.querySelector(s).getBoundingClientRect();
    return r.left >= -1 && r.top >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
  }, menu);
  assert.equal(inside, true, '模型菜单应完整落在当前视口内');
  await page.press('Escape');
  await page.visible(trigger + '[aria-expanded=false]');
  assert.equal(await page.evaluate(s => document.querySelector(s) === document.activeElement, trigger), true,
    '关闭模型菜单应保留创建弹窗并将焦点还给模型按钮');
  if (mobile) await page.click(trigger);
  else await page.press('Enter');
  await page.visible(selected);
  if (mobile) await page.click(selected);
  else {
    await page.visible(menu + ' input[type=search]:focus');
    await page.press('Enter');
  }
  await page.visible(trigger + '[aria-expanded=false]');
}

async function run(host, width, screenshots) {
  const view = await prepare(host, width);
  view.screenshots = screenshots;
  const { page } = view;
  await newProjectThread(view, first, checkModelPicker);
  await ready(page);
  const hash = await page.evaluate(() => location.hash);
  const { threads } = await host.admin.call('thread.list', {});
  assert.equal(threads.length, 2);
  const thread = threads.find(t => '#/threads/' + t.id === hash);
  assert.equal(thread.title, title);
  assert.equal(thread.projectTitle, name);
  assert.equal(thread.cwd, view.project);
  assert.equal(thread.workspace, 'root');
  assert.equal(thread.mode, 'supervised');
  await until(() => host.fake.sessions[1]?.received.length === 1, '首条发送成功');
  const session = host.fake.sessions[1];
  await navigateByProject(view, hash);
  const message = await sendLongMessage(view, session);
  await until(() => host.app.orchestrator.getThread(thread.id).status === 'idle', '第二轮完成');
  await reviewAndReturn(view, hash);
  await verifyDraftIsolation(view, hash, session, message);
  assert.deepEqual(host.fake.sessions[0].received, ['write:已有对话']);
  return { width, paired: view.mobile, project: view.existing ? 'existing' : 'open', delivered: session.received.length, characters: [...message].length,
    noOverflow: true, modelDialog: true, backToList: true, projectSearch: true, gitDiff: true, draftRestored: true, isolated: true };
}

const { values } = parseArgs({ options: {
  dist: { type: 'string' }, screenshots: { type: 'string' }, width: { type: 'string' },
} });
const widths = [320, 375, 1280];
if (values.width) assert.ok(widths.includes(Number(values.width)), '可选宽度为 320、375 和 1280');
if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });
for (const width of values.width ? [Number(values.width)] : widths) {
  const result = await withMobileHost({ dist: values.dist }, host => run(host, width, values.screenshots));
  console.log(JSON.stringify(result));
}
if (!values.width || Number(values.width) === 1280) {
  console.log(JSON.stringify(await withMobileHost({ dist: values.dist }, retryInboxForm)));
}
if (!values.width) {
  for (const running of [false, true]) console.log(JSON.stringify({ receipt: await lostFirstReceipt(values.dist, running) }));
  console.log(JSON.stringify({ delayed: await delayedFirstReceipt(values.dist) }));
  console.log(JSON.stringify({ linkedDrafts: await linkedDrafts(values.dist) }));
}
