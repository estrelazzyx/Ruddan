// FR-GIT-01 / FR-GIT-09 / FR-WS-01 / FR-REV-07 · 临时仓库、回环主机和注入的只读 PR 接口。无需外部账号。
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jobHost } from '../../apps/server/test/job-host.ts';
import { git, makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { chrome, until } from '../../tests/e2e/chrome.mjs';
import { pairDevice } from '../../tests/e2e/cross-environment-inbox.mjs';
import { withMobileHost } from '../../tests/e2e/mobile-host.mjs';
import { route } from '../../tests/e2e/loopback-route.mjs';

const staticDir = resolve(process.env.MARINA_PROFILE_DIST ?? 'apps/web/dist');
const images = process.env.MARINA_GIT_IMAGES;
const capture = async (page, name) => {
  if (images) writeFileSync(join(images, name + '.png'), await page.screenshot());
};
const choose = async (page, field, value) => {
  const selector = '[data-setting="' + field + '"] select';
  await page.visible(selector);
  await page.evaluate((s, v) => {
    const el = document.querySelector(s);
    el.value = v;
    if (el.value !== v) throw new Error('不存在的选项');
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector, value);
};
const fits = async page => assert.equal(await page.evaluate(() => {
  const box = document.querySelector('[data-pr-pane], .m-git-prefs, .m-review');
  return box.scrollWidth <= box.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
}), true);

async function run(t, spec) {
  const host = await jobHost(t, { staticDir });
  const profile = join(host.dir, 'browser');
  mkdirSync(profile);
  const { url } = await host.app.listen(0);
  const browser = chrome(profile);
  const page = (to, width = 320) => browser.page(url + '/#' + to, width < 640, { width, height: width < 640 ? 640 : 860 });
  try { await spec(host, page); }
  finally { await browser.close(); }
}

it('Git 设置 · 真实工作树、独立说明风格和撤销所选暂存', async t => run(t, async (host, open) => {
  const { repo } = host;
  git(repo, ['branch', 'stable']);
  const settings = '/settings?panel=diff';
  const page = await open(settings);
  await page.visible('[data-git-save]');
  await choose(page, 'gitBranchPrefix', 'custom');
  const prefix = '[data-setting="gitBranchPrefix"] input';
  await page.visible(prefix);
  await page.evaluate(s => document.querySelector(s).select(), prefix);
  await page.fill(prefix, 'main/next');
  await page.visible('[data-prefix-conflict]');
  assert.equal(await page.evaluate(() => document.querySelector('[data-git-save]').disabled), true);
  await page.evaluate(s => document.querySelector(s).select(), prefix);
  await page.fill(prefix, 'qa/ui');
  await page.wait(() => document.querySelector('[data-branch-example] code')?.textContent.startsWith('qa/ui/'), '显示真实分支预览');
  await choose(page, 'gitBase', 'branch/stable');
  await choose(page, 'gitCommitStyle', 'plain');
  const squash = '[data-setting=gitSquash] [role=switch]';
  await page.click(squash + '[aria-checked=false]');
  await fits(page);
  await page.evaluate(() => document.querySelector('[data-setting=gitBranchPrefix]').scrollIntoView({ block: 'center' }));
  await capture(page, 'git-settings-320');
  await page.click('[data-git-save]:enabled');
  await page.visible('.m-git-prefs [role=status]');
  const options = await host.call('git.preferences', { projectRoot: repo });
  assert.deepEqual(options.preferences, { branchPrefix: 'qa/ui/', baseBranch: 'stable', commitStyle: 'plain', prStyle: 'conventional', preselectSquash: true });
  const second = await open(settings, 1280);
  await second.visible('[data-git-save]');
  assert.equal(await second.evaluate(s => document.querySelector(s).value, prefix), 'qa/ui/');
  await second.visible(squash + '[aria-checked=true]');
  await capture(second, 'git-settings-1280');
  const { thread } = await host.call('thread.create', {
    title: 'Fix sidebar', driverId: 'claude', command: ['claude'], projectRoot: repo, worktree: 'new',
  });
  assert.match(thread.branch, /^qa\/ui\/fix-sidebar-[a-f0-9]{6}$/);
  const cwd = thread.cwd;
  write(join(cwd, 'src/a.js'), 'staged\n');
  write(join(cwd, 'keep'), 'still staged\n');
  git(cwd, ['add', '-A']);
  write(join(cwd, 'src/a.js'), 'working edit\n');
  const review = '/review/' + thread.id + '?source=';
  const staged = await open(review + 'staged', 1280);
  await staged.visible('[data-draft-style=staged]');
  assert.equal(await staged.evaluate(() => document.querySelector('[data-draft-style=staged]').checked), false);
  await staged.click('[data-draft-generate=staged]');
  await staged.wait(() => document.querySelector('.m-review textarea')?.value.length > 0, '提交说明');
  const before = await staged.evaluate(() => document.querySelector('.m-review textarea').value);
  assert.doesNotMatch(before, /^[a-z]+: /);
  await staged.click('.m-review__file input[aria-label$="src/a.js"]');
  const action = '[data-review-index=staged]:enabled';
  await staged.visible(action);
  await capture(staged, 'git-unstage-1280');
  await staged.evaluate(() => { window.confirm = () => false; });
  await staged.click(action);
  assert.equal(git(cwd, ['show', ':src/a.js']), 'staged\n');
  await staged.evaluate(() => { window.confirm = () => true; });
  await staged.click(action);
  await staged.wait(() => document.querySelectorAll('.m-review__file').length === 1, '仅余一项已暂存');
  assert.equal(git(cwd, ['diff', '--cached', '--name-only']).trim(), 'keep');
  assert.equal(readFileSync(join(cwd, 'src/a.js'), 'utf8'), 'working edit\n');
  assert.equal(await staged.evaluate(() => document.querySelector('.m-review textarea').value), before);
  await staged.evaluate(path => { location.hash = path; }, review + 'uncommitted');
  await staged.visible('[data-review-index=uncommitted]');
  await staged.click('.m-review__file input[aria-label$="src/a.js"]');
  await staged.click('[data-review-index=uncommitted]:enabled');
  await staged.visible('[data-draft-style=staged]');
  assert.equal(git(cwd, ['show', ':src/a.js']), 'working edit\n');
  assert.equal(git(cwd, ['show', ':keep']), 'still staged\n');
  assert.equal(await staged.evaluate(() => document.querySelector('.m-review textarea').value), before);
  await staged.evaluate(path => { location.hash = path; }, review + 'branch');
  await staged.visible('[data-draft-style=branch]');
  assert.equal(await staged.evaluate(() => document.querySelector('[data-draft-style=branch]').checked), true);
  await staged.click('[data-draft-generate=branch]');
  await staged.wait(() => document.querySelector('.m-review textarea')?.value.includes('## '), '生成 PR 文本');
  assert.match(await staged.evaluate(() => document.querySelector('.m-review textarea').value.split('\n')[0]), /[a-z]+: /);
  assert.equal(host.claude.sessions.length, 0);
}));

it('Git 设置 · 搜索定位项目、分支与两种说明样式，跨窗改动不被旧表单覆盖', async t => run(t, async (host, open) => {
  const page = await open('/settings');
  const find = async (query, key) => {
    await page.visible('[data-find-settings]');
    await page.evaluate(() => document.querySelector('[data-find-settings]').select());
    await page.fill('[data-find-settings]', query);
    const link = '[data-go-setting$="setting=' + key + '"]';
    await page.click(link);
    await until(() => page.evaluate(id => document.activeElement?.closest('[data-setting]')?.dataset.setting === id &&
      !!document.querySelector('[data-setting="' + id + '"][data-located]'), key), '搜索跳转到 ' + key);
    await fits(page);
  };
  for (const [query, key] of [['分支前缀','gitBranchPrefix'],['repo','gitProject'],['基准分支','gitBase'],
    ['commit','gitCommitStyle'],['压缩合并','gitSquash'],['PR 描述','gitPrStyle']]) await find(query, key);
  await capture(page, 'git-search-320');
  await choose(page, 'gitPrStyle', 'plain');
  const old = await host.call('git.preferences', { projectRoot: host.repo });
  await host.call('git.savePreferences', { projectRoot: host.repo, preferences: { ...old.preferences, branchPrefix: 'changed' },
    expectedRevision: old.revision });
  await page.click('[data-git-save]:enabled');
  await page.visible('.m-git-prefs [role=alert]');
  const fresh = await host.call('git.preferences', { projectRoot: host.repo });
  assert.equal(fresh.preferences.branchPrefix, 'changed/');
  assert.equal(fresh.preferences.prStyle, 'conventional');
  await capture(page, 'git-conflict-320');
}));

it('Git 设置 · 非 Git 项目从搜索返回可操作的项目选择', async t => run(t, async (host, open) => {
  const dir = join(host.dir, 'other-folder');
  mkdirSync(dir);
  await host.call('project.open', { path: dir });
  const page = await open('/settings?panel=diff&setting=gitBranchPrefix', 375);
  await page.visible('.m-git-prefs [role=alert]');
  await page.wait(() => document.activeElement.closest('[data-setting]')?.dataset.setting === 'gitProject', '非仓库先定位项目选择');
  await capture(page, 'git-missing-375');
  assert.equal(await page.evaluate(() => document.activeElement.closest('[data-setting]')?.dataset.setting ?? ''), 'gitProject');
  await choose(page, 'gitProject', host.repo);
  await page.visible('[data-setting=gitBranchPrefix] select');
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-git-save]:enabled')), false);
}));

it('压缩合并偏好 · 只预选当前 PR，不能代替验证、预览或自动合并确认', async t => run(t, async (host, open) => {
  const calls = [];
  const block = name => async () => { calls.push(name); throw new Error(name); };
  const services = { credential: block('credential'), request: block('request') };
  host.app.ctx.prServices = services;
  host.app.ctx.mergeServices = { ...services, confirm: block('confirm') };
  const thread = await host.create();
  const ref = git(host.repo, ['rev-parse', 'HEAD']).trim();
  const pr = { id: '17', title: 'Update guide', state: 'open', checks: 'passed', hasConflicts: false,
    url: 'https://gitlab.com/example/project/-/merge_requests/17',
    snapshot: { id: 'ready', head: ref, baseBranch: 'main', at: Date.now(), comments: [], checks: [], incomplete: [] } };
  host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(thread.id, JSON.stringify(pr));
  const projectRoot = host.repo;
  const old = await host.call('git.preferences', { projectRoot });
  await host.call('git.savePreferences', { projectRoot, expectedRevision: old.revision,
    preferences: { ...old.preferences, preselectSquash: true } });
  const page = await open('/review/' + thread.id, 1280);
  await page.visible('[data-pr-squash]:checked');
  assert.equal(await page.evaluate(() => document.querySelector('.m-pr__merge input:not([data-pr-squash])').checked), false);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.m-pr__merge button:enabled').length), 0);
  await page.evaluate(() => document.querySelector('[data-pr-squash]').scrollIntoView({ block: 'center' }));
  await capture(page, 'git-squash-1280');
  await page.click('[data-pr-squash]');
  await page.visible('[data-pr-squash]:not(:checked)');
  assert.equal((await host.call('git.preferences', { projectRoot })).preferences.preselectSquash, true);
  assert.equal((await host.call('git.autoMerge', { threadId: thread.id, action: 'status' })).state, 'off');
  assert.deepEqual(calls, []);
}));

it('PR 窗格 · 空记录与已关联状态，手动同步后跳回当前审查', async t => run(t, async (host, open) => {
  const requests = [];
  const linked = await host.create();
  const empty = await host.create();
  let merged = false;
  const checkReadOnly = () => {
    const queries = requests.filter(([path]) => path === '/graphql');
    assert.equal(queries.length, 1, '开放 PR 只额外查询一次必需检查，已合并 PR 不再查询');
    const [, method, body, origin] = queries[0];
    assert.equal(origin, 'https://api.github.com');
    assert.equal(method, 'POST');
    const { query, variables } = JSON.parse(body);
    assert.match(query, /^query Watch\(/);
    assert.doesNotMatch(query, /\bmutation\b/);
    assert.deepEqual(variables, { owner: 'example', name: 'project', number: 42 });
    assert.ok(requests.filter(([path]) => path !== '/graphql').every(([path, verb,, target]) =>
      target === 'https://api.github.com' && path.startsWith('/repos/example/project/') && verb === 'GET'));
  };
  const ref = git(host.repo, ['rev-parse', 'HEAD']).trim();
  const pr = { id: '42', title: 'Update sidebar layout', state: 'open', checks: 'pending', hasConflicts: null,
    url: 'https://github.com/example/project/pull/42',
    snapshot: { id: 'first', head: ref, baseBranch: 'main', at: Date.now() - 30000, comments: [], checks: [
      { name:'TypeScript', status:'passed', summary:'' },
      { name:'Desktop integration', status:'pending', summary:'The desktop build is running.' },
      { name:'Release', status:'skipped', summary:'' },
    ], incomplete: [] } };
  host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(linked.id, JSON.stringify(pr));
  host.app.ctx.prServices = {
    credential: async () => 'local-fixture',
    request: async (endpoint, options) => {
      const url = new URL(String(endpoint));
      requests.push([url.pathname, options?.method ?? 'GET', options?.body, url.origin]);
      if (url.pathname.endsWith('/pulls/42')) return Response.json({
        number: 42, title: 'Update sidebar layout', state: merged ? 'closed' : 'open', merged,
        mergeable: true, base: { ref: 'main' }, head: { sha: ref },
      });
      if (url.pathname.endsWith('/check-runs')) return Response.json({ check_runs: merged ? [{ name: 'Build', conclusion: 'success' }] : [
        { name: 'Build', conclusion: 'success' }, { name: 'Release', conclusion: 'skipped' },
        { name: 'Accessibility', conclusion: 'failure', output: { summary: 'One unlabeled button found.' } },
        { name: 'Desktop integration', status: 'in_progress', output: { summary: 'The desktop build is running.' } },
      ] });
      if (url.pathname.endsWith('/status')) return Response.json({ statuses: [] });
      return Response.json([]);
    },
  };
  const show = async (thread, width) => {
    const page = await open('/threads/' + thread.id, width);
    if (width < 640) await page.click('[data-workspace-menu]');
    await page.click('[data-workspace-tool=pr]');
    await page.visible('[data-pr-pane] h3');
    await fits(page);
    return page;
  };
  const blank = await show(empty, 320);
  assert.equal(await blank.evaluate(() => !!document.querySelector('[data-pr-sync]')), false);
  await capture(blank, 'pr-empty-320');
  const desktop = await show(empty, 1280);
  await desktop.visible('[data-pr-compare]');
  await capture(desktop, 'pr-empty-1280');
  await desktop.click('[data-pr-compare]');
  await until(() => desktop.evaluate(id => location.hash === '#/review/' + id + '?source=branch', empty.id), '进入当前分支比较');
  const page = await show(linked, 1280);
  await page.visible('[data-pr-sync]');
  assert.equal(await page.evaluate(() => document.querySelector('[data-pr-pane] h3 a').href), pr.url);
  assert.deepEqual(requests, []);
  await capture(page, 'pr-before-1280');
  const size = async (name,key,steps) => {
    await page.activate();
    await page.evaluate(() => document.querySelector('[data-workspace-panel=pr] [role=separator]').focus());
    for (let i=0; i<steps; i++) await page.press(key, { shift: true });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    await fits(page);
    const geometry = await page.evaluate(() => {
      const pane = document.querySelector('[data-pr-pane]');
      const box = sel => pane.querySelector(sel).getBoundingClientRect();
      const points = ['[data-pr-copy]','[data-pr-sync]','[data-pr-review]'].map(sel => {
        const el = pane.querySelector(sel);
        const { x, y, height, width } = el.getBoundingClientRect();
        return { y:Math.round(y+height/2), hit:el.contains(document.elementFromPoint(x+width/2,y+height/2)) };
      });
      return {width:pane.clientWidth, inline:box('.m-pr-side__facts').left>box('.m-pr-side__checks').right,
        hit:points.every(p=>p.hit), controls:new Set(points.map(p=>p.y)).size, windowWidth: innerWidth,
        copyText:box('[data-pr-copy] span').width>0, order:[...pane.querySelectorAll('[data-pr-check]')].map(el => el.dataset.prCheck)};
    });
    if (images) console.log(name, JSON.stringify(geometry));
    await capture(page, name);
    assert.equal(geometry.windowWidth, 1280);
    assert.equal(geometry.hit, true);
    assert.equal(geometry.controls, 1);
    assert.deepEqual(geometry.order, ['failed','pending','passed','skipped']);
    return geometry;
  };
  // thread.get 只提供汇总；不能把未读取的评论显示成零条，或为打开窗格而主动同步。
  assert.equal(await page.evaluate(() => !!document.querySelector('[data-pr-check]')), false);
  await page.click('[data-pr-sync]');
  await until(() => requests.length > 0, '只在实点后同步平台');
  await page.visible('[data-pr-check=failed] summary');
  checkReadOnly();
  await page.visible('[data-pr-check=pending] summary');
  const count = requests.length;
  await capture(page, 'pr-synced-1280');
  const small = await size('pr-compact-1280', 'ArrowRight', 4);
  assert.ok(small.width < 345 && !small.inline && !small.copyText);
  const large = await size('pr-wide-1280', 'ArrowLeft', 5);
  assert.ok(large.width >= 530 && large.inline && large.copyText);
  await page.click('[data-pr-check=failed] summary');
  await page.visible('[data-pr-check=failed] details[open] p');
  await fits(page);
  await capture(page, 'pr-wide-details-1280');
  assert.equal(requests.length, count);
  merged = true;
  await page.click('[data-pr-sync]');
  await page.wait(() => /已合并|Merged/.test(document.querySelector('[data-pr-pane]')?.textContent), '新状态');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[data-pr-check]')].map(el => el.dataset.prCheck)), ['passed']);
  checkReadOnly();
  assert.ok(requests.slice(count).every(([path, method]) => path.startsWith('/repos/example/project/') && method === 'GET'));
  await capture(page, 'pr-merged-1280');
  await page.click('[data-pr-review]');
  await page.visible('.m-review .m-pr a');
  assert.equal(await page.evaluate(() => location.hash.split('?')[0]), '#/review/' + linked.id);
  assert.equal(await page.evaluate(() => document.querySelector('.m-review .m-pr a').href), pr.url);
  // The same window still has room for a desktop dock when the dock itself is very narrow.
  const fresh = await host.create();
  const beforeOpen = requests.length;
  host.app.orchestrator.store.db.raw.prepare('INSERT INTO thread_pr VALUES(?,?)').run(fresh.id,
    JSON.stringify({ ...pr, snapshot:undefined, title:'Unusually-long-heading-' + 'source'.repeat(14) }));
  const en = await open('/settings', 1280);
  await choose(en, 'language', 'en');
  await en.evaluate(id => { location.hash = '#/threads/' + id; }, fresh.id);
  await en.click('[data-workspace-tool=pr]');
  await en.visible('[data-pr-pane] h3 a');
  await en.evaluate(() => document.querySelector('[data-workspace-panel=pr] [role=separator]').focus());
  for (let i=0; i<5; i++) await en.press('ArrowRight', { shift:true });
  await en.wait(() => document.querySelector('[data-pr-pane]').clientWidth < 345, '英文窄栏');
  await fits(en);
  assert.match(await en.evaluate(() => document.querySelector('[data-pr-pane]').innerText), /Open at creation/);
  await capture(en, 'pr-unsynced-en-1280');
  assert.ok(await en.evaluate(() => {
    const number = document.querySelector('.m-pr-side__identity strong');
    return number.scrollWidth <= number.clientWidth && number.clientHeight <= Math.ceil(parseFloat(getComputedStyle(number).lineHeight));
  }), 'PR 编号在窄栏内不折行');
  assert.equal(requests.length, beforeOpen);
  assert.equal(host.claude.sessions.length, 0);
}));

it('PR 窗格 · 配对控制与只读设备均仅读取主机记录，断线不重放，撤销清除已显示内容', async () => {
  const relay = await route();
  try {
    await withMobileHost({ dist: staticDir, origins: [relay.url] }, async host => {
      const { app, directory, admin, browser } = host;
      relay.connect(host.port);
      const projectRoot = realpathSync(makeRepo(directory, 'pr-preview'));
      const { thread } = await admin.call('thread.create', {
        driverId: 'fake', command: [process.execPath], projectRoot, title: 'Review locally', worktree: 'root',
      });
      const calls = [];
      const deny = name => async () => { calls.push(name); throw new Error(name); };
      app.ctx.prServices = { credential: deny('credential'), request: deny('request') };
      const pr = { id: '5', title: 'Offline-review-' + 'sample'.repeat(11), state: 'open', checks: 'pending', hasConflicts: null,
        url: 'https://github.com/example/project/pull/5',
        snapshot: { id: 'offline', head: git(projectRoot, ['rev-parse', 'HEAD']).trim(), baseBranch: 'release/' + 'very-long-branch'.repeat(4),
          at: Date.now(), comments: [], checks: [], incomplete: [] } };
      const put = app.orchestrator.store.db.raw.prepare('INSERT OR REPLACE INTO thread_pr VALUES(?,?)');
      for (const [width, role] of [[320, 'controller'], [375, 'viewer']]) {
        put.run(thread.id, JSON.stringify(pr));
        const page = await browser.page(relay.url + '/#/threads/' + thread.id, true, { width, height: 640 });
        await pairDevice(page, host, '.m-join', role);
        await page.visible('.m-thread h1[title]');
        await page.click('[data-workspace-menu]');
        await page.click('[data-workspace-tool=pr]');
        await page.visible('[data-pr-pane] h3 a');
        const record = () => page.evaluate(() => {
          const pane = document.querySelector('[data-pr-pane]');
          return [pane?.querySelector('h3 a')?.href, !!pane?.querySelector('[data-pr-sync]')];
        });
        assert.deepEqual(await record(), [pr.url, false]);
        await fits(page);
        assert.ok(await page.evaluate(() => {
          const pane = document.querySelector('[data-pr-pane]');
          const actions = [...pane.querySelectorAll('[data-pr-copy], [data-pr-reload], [data-pr-review]')];
          return actions.length === 3 && actions.every(el => {
            const { x, y, width, height } = el.getBoundingClientRect();
            return width >= 44 && height >= 44 && el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          });
        }), '配对手机的三个操作均可点击');
        await capture(page, 'pr-' + role + '-' + width);
        if (role === 'viewer') {
          relay.disconnect();
          await page.wait(() => /已离线|Offline/.test(document.querySelector('[data-pr-pane]')?.textContent), '断线后标记上次记录');
          assert.deepEqual(await record(), [pr.url, false]);
          assert.equal(await page.evaluate(() => !!document.querySelector('[data-pr-review]')), false);
          await capture(page, 'pr-offline-375');
          put.run(thread.id, JSON.stringify({ ...pr, title: 'Owner updated PR while offline', state: 'closed' }));
          relay.connect(host.port);
          await page.wait(() => document.querySelector('[data-pr-pane] h3')?.textContent.includes('Owner updated PR'), '重连后核对主机的最新记录');
          assert.deepEqual(await record(), [pr.url, false]);
        }
        const { devices } = await admin.call('session.list', {});
        // 历史设备撤销后仍可以在主机端查到。
        const active = devices.filter(device => device.state === 'active');
        assert.deepEqual(active.map(device => device.role), [role]);
        await admin.call('session.revokeDevice', { deviceId: active[0].id });
        await page.visible('.m-join input[type=password]');
        assert.equal(await page.evaluate(() => !!document.querySelector('[data-pr-pane]')), false);
      }
      assert.deepEqual(calls, []);
      assert.equal(host.fake.sessions.length, 0);
    });
  } finally { relay.close(); }
});
