// Exercise the production click rules using genuine browser input. Native IPC is covered separately.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chrome } from '../../../tests/e2e/chrome.mjs';

const work = mkdtempSync(join(tmpdir(), 'ruddan-links-'));
const ui = resolve(import.meta.dirname, '../ui');
const shots = process.argv[2] && resolve(process.argv[2]);
const browser = chrome(work);

async function gestures() {
  const listener = readFileSync(join(ui, '../src-tauri/src/links/anchor.js'), 'utf8');
  const signal = "location.assign('ruddan-link://review/')";
  assert.equal(listener.split(signal).length, 2);
  const fixture = join(work, 'page.html');
  // Cancel every navigation after observing whether the desktop listener handled it.
  writeFileSync(fixture, `<!doctype html>
    <a href="https://example.org/r/pull/4?view=files#L3" target="_blank"><b id="file">Changes</b></a>
    <script>window.count = 0; window.handled = [];
    ${listener.replace(signal, 'window.count++')}
    window.addEventListener('click', e => { window.handled.push(e.defaultPrevented); e.preventDefault(); });
    </script>`);
  const { click, evaluate, press, wait } = await browser.page(pathToFileURL(fixture).href, false, { width: 500, height: 350 });
  await wait(() => typeof window.__ruddanTakeLink === 'function', 'Load anchor rules');
  await evaluate(() => document.querySelector('a').click());
  assert.equal(await evaluate(() => window.count), 0, 'no scripted launch');
  await click('#file');
  await click('#file');
  const url = 'https://example.org/r/pull/4?view=files#L3';
  const read = () => evaluate(() => [window.count, window.__ruddanTakeLink(), window.__ruddanTakeLink()]);
  assert.deepEqual(await read(), [1, url, null]);
  await evaluate(() => document.querySelector('a').focus());
  await press('Enter');
  assert.deepEqual(await read(), [2, url, null]);
  for (const [href, target, download, cancel] of [
    [url, '_self'], [url, '_blank', true], [url, '_blank', false, true],
    ['file:///tmp/test', '_blank'], ['mailto:name@example.org', '_blank'],
    ['http://name@example.org/', '_blank'], ['http://localhost:0/', '_blank'],
    ['https://example.org/' + 'a'.repeat(4100), '_blank'],
  ]) {
    await evaluate((href, target, download, cancel) => {
      const anchor = document.querySelector('a');
      anchor.href = href;
      anchor.target = target;
      anchor.toggleAttribute('download', !!download);
      if (cancel) anchor.addEventListener('click', e => e.preventDefault(), { once: true });
    }, href, target, !!download, !!cancel);
    await click('#file');
    assert.deepEqual(await read(), [2, null, null]);
  }
  assert.deepEqual(await evaluate(() => window.handled.slice(0, 4)), [false, true, true, true]);
  console.log('Keyboard, pointer, blocked inputs, cancellation and single consumption verified');
}

function mock() {
  const mode = location.search.slice(1);
  window.actions = [];
  window.request = {
    origin: 'http://127.0.0.1:47110',
    address: 'https://github.com/example/project/pull/17?view=diff#files',
  };
  if (mode === 'long') {
    window.request.origin = 'https://' + 'source.'.repeat(20) + 'example.org';
    window.request.address = 'https://' + 'project.'.repeat(16) + 'example.org/' + 'a'.repeat(2600);
  }
  Object.defineProperty(navigator, 'clipboard', { value: {
    async writeText(text) {
      if (mode === 'failed') throw new Error('Fallback');
      window.copied = text;
    },
  } });
  window.__TAURI_INTERNALS__ = {
    async invoke(cmd, args) {
      if (cmd === 'link_details') {
        if (mode === 'lost') throw new Error('Gone');
        return window.request;
      }
      if (cmd !== 'resolve_link') throw new Error('Unexpected IPC');
      window.actions.push(args);
      if (args.open && mode === 'failed') throw 'open-failed';
    },
  };
}

async function confirmation(width, height, locale, mode) {
  const file = join(work, 'test.html');
  const { wait, evaluate, click, press, screenshot } = await browser.page(
    pathToFileURL(file).href + '?' + mode, false, { width, height, colorScheme: mode === 'normal' ? 'light' : 'dark' });
  await wait(() => document.getElementById('address')?.value || document.getElementById('status')?.textContent, 'Load details');
  assert.equal(await evaluate(() => document.activeElement.id), 'cancel');
  if (await evaluate(() => document.documentElement.lang) !== locale) await click('#language');
  assert.equal(await evaluate(() => document.documentElement.lang), locale);
  const capture = async step => {
    const sizes = await evaluate(() => {
      const btn = document.getElementById('cancel').getBoundingClientRect();
      const host = document.getElementById('host').getBoundingClientRect();
      const actions = document.querySelectorAll('.actions button:not([hidden])');
      return { overflow: document.documentElement.scrollWidth - innerWidth, height: document.documentElement.scrollHeight,
        hostBottom: Math.ceil(host.bottom), buttonsBottom: Math.ceil(btn.bottom), hit: [...actions].every(action => {
          const { x, y, width, height } = action.getBoundingClientRect();
          return document.elementFromPoint(x + width / 2, y + height / 2) === action;
        }) };
    });
    if (shots) writeFileSync(join(shots, [width, locale, mode, step].join('-') + '.png'), await screenshot());
    assert.ok(sizes.overflow <= 0 && sizes.buttonsBottom <= height && sizes.hit, JSON.stringify(sizes));
    assert.ok(sizes.hostBottom < sizes.buttonsBottom - 44, 'Host is visible above the buttons');
    return sizes;
  };
  const initial = await capture('first');
  assert.deepEqual(await evaluate(() => window.actions), []);
  if (mode === 'lost') {
    assert.equal(await evaluate(() => document.getElementById('open').disabled && document.getElementById('copy').disabled), true);
    await click('#cancel');
  } else {
    assert.equal(await evaluate(() => document.getElementById('host').textContent === new URL(window.request.address).origin &&
      document.getElementById('address').value === window.request.address &&
      document.getElementById('source').textContent === window.request.origin), true);
    if (mode === 'failed') {
      await click('#open');
      await wait(() => document.querySelector('#status[data-error]'), 'Browser unavailable');
      await capture('error');
      await click('#copy');
      assert.equal(await evaluate(() => {
        const a = document.getElementById('address');
        return a.selectionStart === 0 && a.selectionEnd === a.value.length;
      }), true);
      await capture('selected');
      await click('#cancel');
    } else if (mode === 'escape') {
      await press('Escape');
    } else {
      await click('#copy');
      assert.equal(await evaluate(() => window.copied === window.request.address), true);
      await capture('copied');
      await click('#open');
      await evaluate(() => document.getElementById('open').click());
    }
  }
  const expected = mode === 'failed' ? [true, false] : [mode === 'normal' || mode === 'long'];
  assert.deepEqual(await evaluate(() => window.actions), expected.map(open => ({ open })));
  console.log(JSON.stringify({ width, height, locale, mode, initial }));
}

try {
  if (shots) mkdirSync(shots, { recursive: true });
  for (const asset of ['connect.css', 'link.css', 'link.js']) copyFileSync(join(ui, asset), join(work, asset));
  const markup = readFileSync(join(ui, 'link.html'), 'utf8');
  writeFileSync(join(work, 'test.html'), markup.replace('<script defer', '<script>(' + mock.toString() + ')()</script><script defer'));
  await gestures();
  await confirmation(496, 347, 'zh-CN', 'normal');
  await confirmation(496, 347, 'en', 'escape');
  await confirmation(330, 320, 'zh-CN', 'long');
  await confirmation(330, 320, 'en', 'failed');
  await confirmation(600, 430, 'zh-CN', 'lost');
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
