// Check layout and real keyboard/mouse events offline. Native IPC is covered by verify-webview.mjs.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chrome } from '../../../tests/e2e/chrome.mjs';

const work = mkdtempSync(join(tmpdir(), 'ruddan-chooser-'));
const ui = resolve(import.meta.dirname, '../ui');
const shots = process.argv[2] && resolve(process.argv[2]);
const browser = chrome(work);

function mock() {
  const chosen = { mode: 'remote', url: 'https://dev.example.org:4321/work' };
  const sessions = [{ local: true, url: 'http://127.0.0.1:41111' }, { local: false, url: chosen.url }];
  const params = new URLSearchParams(location.search);
  let preference = params.has('saved') ? chosen : { mode: 'local' };
  window.actions = [];
  window.__TAURI_INTERNALS__ = {
    async invoke(name, detail) {
      if (name === 'connection_settings') return { preference, sessions: params.has('empty') ? [] : sessions };
      if (name !== 'apply_connection') throw new Error('Unexpected command');
      const { request } = detail;
      window.actions.push(request);
      if (request.next === 'remember') preference = request.choice;
      if (request.next === 'ask') preference = { mode: 'ask' };
    },
  };
}

try {
  if (shots) mkdirSync(shots, { recursive: true });
  for (const asset of ['connect.css', 'connect.js']) copyFileSync(join(ui, asset), join(work, asset));
  const markup = readFileSync(join(ui, 'connect.html'), 'utf8');
  const file = join(work, 'test.html');
  writeFileSync(file, markup.replace('<script defer', '<script>(' + mock.toString() + ')()</script><script defer'));
  for (const [width, height, language, query] of [
    [530, 596, 'zh-CN', 'empty'], [530, 596, 'en', 'saved'], [340, 370, 'en', 'dark'],
    [400, 600, 'zh-CN', 'saved&dark'], [740, 760, 'en', 'empty&dark'],
  ]) {
    const page = await browser.page(pathToFileURL(file).href + '?' + query, false, {
      width, height, colorScheme: query.includes('dark') ? 'dark' : 'light',
    });
    const { wait, evaluate, click, fill, press, screenshot } = page;
    await wait(() => document.querySelector('#choices:enabled'), 'Load connection options');
    if (await evaluate(() => document.documentElement.lang) !== language) await click('#language');
    // Native select popups live outside the page in macOS Chrome. Dispatch their committed value.
    const choose = (name, value) => evaluate((id, option) => {
      const input = document.getElementById(id);
      input.value = option;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, name, value);
    const hasSessions = !query.includes('empty');
    assert.equal(await evaluate(() => document.documentElement.lang), language);
    assert.equal(await evaluate(() => !document.getElementById('opened').hidden), hasSessions);
    const capture = async step => {
      const measures = await evaluate(() => {
        const rect = document.getElementById('open').getBoundingClientRect();
        return { overflow: document.documentElement.scrollWidth - innerWidth,
          bottom: Math.ceil(rect.bottom), height: document.documentElement.scrollHeight };
      });
      assert.ok(measures.overflow <= 0);
      assert.ok(measures.bottom <= height, 'Keep actions visible at every size');
      if (shots) writeFileSync(join(shots, width + '-' + language + '-' + step + '.png'), await screenshot());
      return measures;
    };
    const initial = await capture('start');
    if (hasSessions) {
      await choose('sessions', '1');
      assert.equal(await evaluate(() => document.getElementById('address').value), 'https://dev.example.org:4321/work');
      assert.equal(await evaluate(() => document.getElementById('open').textContent), language === 'en' ? 'Go to window' : '回到窗口');
    }
    await click('label[for=local]');
    await press('ArrowRight');
    await wait(() => !document.getElementById('host-fields').hidden, 'Select by keyboard');
    await evaluate(() => document.getElementById('address').select());
    await fill('#address', 'https://dev.example.org/path?bad');
    await press('Enter');
    assert.equal(await evaluate(() => window.actions.length), 0);
    assert.equal(await evaluate(() => document.activeElement.getAttribute('aria-invalid')), 'true');
    await capture('invalid');
    await evaluate(() => document.getElementById('address').select());
    await fill('#address', 'https://EXAMPLE.org:443/work/#/threads/123?tab=details');
    await click('#use-host');
    assert.equal(await evaluate(() => document.getElementById('address').value), 'https://example.org/work');
    assert.equal(await evaluate(() => window.actions.length), 0);
    await press('Tab');
    await choose('next', 'remember');
    const ready = await capture('remote');
    await click('#save');
    await wait(() => document.querySelector('#summary').textContent.includes('https://example.org/work'), 'Save choice');
    await click('#open');
    const selection = { mode: 'remote', url: 'https://example.org/work' };
    assert.deepEqual(await evaluate(() => window.actions), [
      { open: false, next: 'remember', choice: selection },
      { open: true, next: 'keep', choice: selection },
    ]);
    console.log(JSON.stringify({ width, height, language, initial, ready }));
  }
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
