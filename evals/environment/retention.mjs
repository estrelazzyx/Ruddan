// 只操作本次创建的 Git 仓库。以可控的服务端时间覆盖保留期两边的实际磁盘结果。
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { git, makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { within } from '../../apps/server/src/workspace/checkout.ts';
import { until } from '../../tests/e2e/chrome.mjs';

const choice = 'select:has(option[value="keepDays"])';
const confirm = 'dialog[open] .m-btn--danger';

async function policy(page, value) {
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.click('[data-dest=environment]');
  await page.visible(choice);
  await page.evaluate((selector, mode) => {
    const select = document.querySelector(selector);
    select.value = mode;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, choice, value);
}

async function openArchive(page, tree) {
  await page.evaluate(id => { location.hash = '#/threads/' + id; }, tree.threadId);
  await page.visible('.m-thread__more > summary');
  await page.wait(() => !!document.querySelector('.m-transcript__wrap[data-sync="live"]'), '线程实时同步');
  await page.click('.m-thread__more > summary');
  await page.click('.m-thread__more .m-menu__item:last-child');
  await page.visible(confirm);
  const state = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[open]');
    const footer = dialog.querySelector('footer');
    return { path: dialog.querySelector('.m-wt__path').textContent, buttons: footer.querySelectorAll('button').length,
      text: dialog.textContent, clipped: footer.scrollWidth > footer.clientWidth + 1 ||
        dialog.scrollWidth > dialog.clientWidth + 1 || dialog.getBoundingClientRect().right > innerWidth + 1 };
  });
  assert.equal(state.path, tree.path);
  assert.equal(state.buttons, 3);
  assert.equal(state.clipped, false, '工作树归档弹窗有内容超出屏幕');
  return state.text;
}

export async function verifyRetention(browser, url, app, dir) {
  const core = app.orchestrator;
  const ws = core.modules.workspace;
  const cwd = realpathSync(makeRepo(dir, '临时 保留项目'));
  const create = async i => {
    const entry = await core.execute({ type: 'thread.create', commandId: 'retention-' + i, driverId: 'fake',
      title: '按归档规则处理 ' + i, cwd, projectRoot: cwd, worktree: 'new', command: [process.execPath] });
    assert.ok(entry.ok && entry.threadId);
    const tree = ws.getWorktree(entry.threadId);
    assert.ok(tree && within(realpathSync(dir), realpathSync(tree.path)));
    write(join(tree.path, 'src', 'notes'), '第 ' + i + ' 个工作树\n');
    git(tree.path, ['add', 'src']);
    git(tree.path, ['commit', '-q', '-m', '核对归档']);
    return tree;
  };
  const phone = await browser.page(url + '/#/settings', true);
  const tree = await create(1);
  await policy(phone, 'keepDays');
  await phone.visible('.m-set-row__number');
  assert.equal(await phone.evaluate(() => document.querySelector('.m-set-row__number').value), '30');
  await phone.evaluate(() => {
    const input = document.querySelector('.m-set-row__number');
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.blur();
  });
  await until(() => app.settings.get().keepDays === 2, '保存两天保留期');
  const first = await openArchive(phone, tree);
  assert.match(first, /2 天|2 days/);
  assert.match(first, /尚未合并|unmerged/);
  await phone.click(confirm);
  await until(() => ws.retention.pending(tree.threadId)?.mode === 'keepDays', '归档并登记清理');
  await phone.evaluate(() => { location.hash = '#/worktrees'; });
  await phone.visible('[data-cleanup="keepDays"]');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await phone.click('.m-wt td a');
  await phone.wait(() => /取消归档|Unarchive/.test(document.querySelector('.m-thread__more')?.textContent), '已归档');
  await phone.click('.m-thread__more > summary');
  await phone.click('.m-thread__more .m-menu__item:last-child');
  await until(() => !core.getThread(tree.threadId).isArchived, '撤销归档');
  assert.equal(ws.retention.pending(tree.threadId), undefined);
  await phone.wait(() => !/取消归档|Unarchive/.test(document.querySelector('.m-thread__more')?.textContent), '重新启用归档按钮');
  await openArchive(phone, tree);
  await phone.click(confirm);
  await until(() => !!ws.retention.pending(tree.threadId), '重新登记保留期');
  const eligible = ws.retention.pending(tree.threadId).eligibleAt;
  const originalNow = core.now;
  try {
    core.now = () => eligible - 1;
    await ws.retention.checkDue(core);
    assert.ok(existsSync(tree.path));
    core.now = () => eligible;
    await ws.retention.checkDue(core);
    assert.ok(!existsSync(tree.path));
    assert.equal(git(cwd, ['show', tree.branch + ':src/notes']), '第 1 个工作树\n');
    await phone.wait(() => /工作树已清理|worktree was removed/.test(document.querySelector('.m-composer__hint')?.textContent),
      '到期后已打开的线程改为只读');
  } finally { core.now = originalNow; }

  const later = await create(2);
  await policy(phone, 'autoOnMerge');
  await until(() => app.settings.get().worktreeCleanup === 'autoOnMerge', '切换到合并后清理');
  const notice = await openArchive(phone, later);
  assert.match(notice, /main/);
  await phone.click(confirm);
  await until(() => ws.retention.pending(later.threadId)?.mode === 'autoOnMerge', '登记合并后清理');
  await ws.retention.checkDue(core);
  assert.ok(existsSync(later.path));
  git(cwd, ['merge', '--ff-only', '-q', later.branch]);
  await ws.retention.checkDue(core);
  assert.ok(!existsSync(later.path));
  assert.equal(git(cwd, ['show', later.branch + ':src/notes']), '第 2 个工作树\n');
  return { narrow: 375, cancelled: 1, keptUntilExpiry: true, unmergedBranchKept: true,
    cleanedAfterMerge: true, conversationsKept: [tree, later].filter(t => core.getThread(t.threadId)).length };
}
