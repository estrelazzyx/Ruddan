// 只加载进临时目录中的生产包副本。按帧观察真实页面，不改组件、样式或业务请求。
import { pages } from './pages.mjs';
import { checkWorktreePage } from './worktree-probe.mjs';

const port = new URL(import.meta.url).searchParams.get('port');
const control = 'http://127.0.0.1:' + port;
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
const encoder = new TextEncoder();
const routes = {};
const pending = new Map();
let bytes = 0;
const calls = [];
// 侧栏和两个列表共用当前连接的未归档目录。只保留字节数，不保留线程内容。
let directory;
let measuringCreate = false;
const createTrace = [];
let update = null;
// 只统计本地合成样本的帧长、RPC 方法和完成状态。正文不保存或回传。
window.WebSocket = class extends WebSocket {
  constructor(...args) {
    super(...args);
    this.addEventListener('close', () => {
      if (directory?.socket === this) directory = undefined;
    });
    this.addEventListener('message', ({ data }) => {
      const size = encoder.encode(data).byteLength;
      bytes += size;
      const frame = JSON.parse(data);
      if (update && frame.method === 'event' && frame.params?.type === 'thread.event' &&
          frame.params.threadId === 'perf' && frame.params.payload?.text === update.marker) {
        update.received ??= performance.now() - update.started;
      }
      if (pending.has(frame.id)) {
        if (pending.get(frame.id) === 'thread.list' && this.directoryRequest === frame.id) {
          const listed = !frame.error && frame.result?.threads?.some(thread => thread.id === 'perf');
          directory = listed ? { socket: this, size } : undefined;
          this.directoryRequest = undefined;
        }
        if (measuringCreate) createTrace.push({ end: pending.get(frame.id), at: performance.now() });
        calls.push({ method: pending.get(frame.id), ok: !frame.error });
        pending.delete(frame.id);
      }
    });
  }
  send(data) {
    const { id, method, params } = JSON.parse(data);
    if (method === 'thread.list' && !params?.includeArchived) this.directoryRequest = id;
    if (measuringCreate) createTrace.push({ start: method, at: performance.now() });
    if (typeof id === 'number') pending.set(id, method);
    super.send(data);
  }
};
const post = async (route, body) => {
  const response = await fetch(control + route, { method: 'POST', body: JSON.stringify(body) });
  if (!response.ok) throw new Error('测试进程未接受请求 ' + route);
};

async function waitFor(condition, what) {
  const timeout = performance.now() + 10000;
  while (!condition()) {
    if (performance.now() > timeout) throw new Error('等待' + what + '超时');
    await nextFrame();
  }
}

async function visit(page, initial = false) {
  const started = performance.now();
  const previous = directory;
  if (!initial) {
    bytes = 0;
    calls.length = 0;
    location.hash = '#' + page.path.replace(':threadId', 'perf');
  }
  let quiet = 0;
  const directoryReady = () => directory?.socket.readyState === WebSocket.OPEN && !!document.querySelector(page.directoryRow);
  const received = () => {
    if (page.directoryRow && !directoryReady()) return false;
    if (page.directoryRow && page.required === 'thread.list') return true;
    return !page.required || calls.some(c => c.method === page.required && c.ok);
  };
  try {
    await waitFor(() => {
      const loaded = document.querySelector(page.selector) && received();
      quiet = loaded && !pending.size ? quiet + 1 : 0;
      return quiet >= 4;
    }, page.name);
  } catch (error) {
    // 只记录探针条件和方法名，不写请求参数、正文或路径。
    const state = { element: !!document.querySelector(page.selector), required: page.required,
      received: received(), directoryReady: page.directoryRow && directoryReady(),
      pending: [...new Set(pending.values())].slice(0, 10), quiet,
      elapsedMs: Math.round(performance.now() - started) };
    throw new Error(error.message + ' ' + JSON.stringify(state), { cause: error });
  }
  const failed = calls.find(c => !c.ok);
  if (failed) throw new Error(page.name + ' 请求失败 ' + failed.method);
  routes[page.path] = { bytes, calls: calls.length, elapsedMs: Math.round(performance.now() - started) };
  if (page.directoryRow) {
    routes[page.path].directory = { bytes: directory.size, reused: previous === directory };
  }
}

async function scroll(selector) {
  const el = document.querySelector(selector);
  if (!el || el.clientHeight < 1 || el.scrollHeight < el.clientHeight * 2) {
    throw new Error(selector + ' 没有可滚动的长内容');
  }
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  await document.fonts.ready;
  // 翻页后 React 会在 effect 中恢复阅读位置。等恢复结束再把起点固定到第一行。
  for (let i = 0; i < 6; i++) await nextFrame();
  el.scrollTop = 0;
  await nextFrame();
  if (el.scrollTop !== 0) throw new Error(selector + ' 未滚动到起点');
  const distance = el.scrollHeight - el.clientHeight;
  const intervals = [];
  let last = await nextFrame();
  let changes = 0;
  for (let i = 1; i <= 120; i++) {
    const before = el.scrollTop;
    el.scrollTop = Math.round(distance * i / 120);
    const tick = await nextFrame();
    intervals.push(tick - last);
    last = tick;
    if (el.scrollTop > before) changes++;
  }
  const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
  if (changes !== intervals.length || remaining > 1) {
    throw new Error(selector + ' 未实际滚动到末尾 ' + JSON.stringify({ changes, remaining, distance, position: el.scrollTop }));
  }
  return intervals;
}

async function createThread() {
  location.hash = '#/threads?new=1';
  const form = () => document.querySelector('.m-new-thread[open] form');
  const select = value => Array.from(form()?.querySelectorAll('select') ?? []).find(
    input => Array.from(input.options).some(option => option.value === value));
  const fake = () => form()?.querySelector('[data-model-picker][data-driver="fake"]');
  const demo = () => Array.from(form()?.querySelectorAll('select option') ?? []).find(
    option => option.value.endsWith('演示 project'));
  await waitFor(() => fake() && demo(), '项目和模拟驱动');
  const option = demo();
  const project = option.closest('select');
  project.value = option.value;
  project.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => select('root'), '项目运行位置');
  const place = select('root');
  place.value = 'root';
  place.dispatchEvent(new Event('change', { bubbles: true }));
  function fill(input, text) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  fill(form().querySelector('.m-create__advanced input:required'), new URL(import.meta.url).searchParams.get('program'));
  fill(form().querySelector('.m-create__title input'), '新建输入延迟');
  const submit = () => form()?.querySelector('button[type="submit"]:enabled');
  await waitFor(() => submit() && !pending.size && fake(), '创建按钮');
  // 用 DOM 变化测量真正可输入的时刻。另记首个绘制机会和订阅回执，避免把两者混为输入门槛。
  const start = performance.now();
  measuringCreate = true;
  const elapsed = await new Promise((resolve, reject) => {
    const watch = new MutationObserver(() => {
      const editor = document.querySelector('.m-composer__textarea:enabled');
      if (!editor || editor.readOnly || document.querySelector('.m-thread__title')?.textContent !== '新建输入延迟') return;
      watch.disconnect();
      clearTimeout(timer);
      editor.focus();
      if (document.activeElement !== editor) reject(new Error('新建线程输入框无法聚焦'));
      else resolve(performance.now() - start);
    });
    const timer = setTimeout(() => { watch.disconnect(); reject(new Error('新建线程输入框超时')); }, 10000);
    watch.observe(document.body, { childList: true, attributes: true, characterData: true, subtree: true });
    submit().click();
  });
  await nextFrame();
  createTrace.push({ end: 'firstFrame', at: performance.now() });
  await waitFor(() => createTrace.some(t => t.end === 'thread.subscribe') &&
    document.querySelector('.m-transcript__wrap[data-sync="live"]'), '新线程订阅');
  measuringCreate = false;
  if (createTrace.some(entry => ['checkpoint.list', 'git.worktrees'].includes(entry.start))) {
    throw new Error('新建线程不应提前读取工作树或检查点');
  }
  for (const entry of createTrace) entry.at -= start;
  const checkpointCalls = () => calls.filter(c => c.ok && c.method === 'checkpoint.list').length;
  const before = checkpointCalls();
  document.querySelector('.m-thread__more > summary')?.click();
  const open = document.querySelector('.m-thread__actions [data-checkpoints]');
  if (!open || !open.getClientRects().length || open.disabled) throw new Error('无法打开检查点面板');
  open.click();
  await waitFor(() => document.querySelector('dialog[open] .m-rollback') &&
    checkpointCalls() > before && !pending.size, '检查点按需加载');
  document.querySelector('dialog[open] .m-rollback').closest('dialog').close();
  for (let i = 0; i < 4; i++) await nextFrame();
  if (checkpointCalls() !== before + 1 || document.querySelector('dialog[open] .m-rollback')) {
    throw new Error('检查点面板关闭或请求次数异常');
  }
  return elapsed;
}

async function run() {
  const messages = () => document.querySelectorAll('.m-transcript .m-msg').length;
  await waitFor(() => messages() === 200 && document.querySelector('.m-composer__textarea:enabled') &&
    document.querySelector('.m-transcript__wrap[data-sync="live"]'), '首屏消息和输入框');
  const editor = document.querySelector('.m-composer__textarea');
  editor.focus();
  if (document.activeElement !== editor || editor.readOnly) throw new Error('输入框不可用');
  const interactiveMs = performance.now();
  const { fetchStart, requestStart, responseStart, responseEnd, domInteractive, domContentLoadedEventEnd, loadEventEnd } = performance.getEntriesByType('navigation')[0];
  const timings = { fetchStart, requestStart, responseStart, responseEnd, domInteractive, domContentLoadedEventEnd, loadEventEnd };
  const assets = performance.getEntriesByType('resource').filter(r => new URL(r.name).pathname.startsWith('/assets/'));
  const assetBytes = assets.reduce((sum, r) => sum + r.decodedBodySize, 0);
  if (assetBytes === 0 || assets.some(asset => asset.decodedBodySize === 0)) throw new Error('未取得首屏构建资源大小');
  await visit(pages[0], true);

  // 点击产品自身的“加载更早消息”，直到能看到全部真实历史。
  while (messages() < 1200) {
    const n = messages();
    const button = document.querySelector('.m-transcript__older');
    if (!button || button.disabled) throw new Error('无法继续翻页，已加载 ' + n + ' 条消息');
    button.click();
    await waitFor(() => messages() > n, '更早的消息');
  }
  const conversation = await scroll('.m-transcript');
  const paint = [];
  const paintTrace = [];
  const transcript = document.querySelector('.m-transcript__inner');
  const observer = new MutationObserver(() => {
    if (update && update.committed === undefined && transcript.lastElementChild?.textContent.endsWith(update.marker)) {
      update.committed = performance.now() - update.started;
    }
  });
  observer.observe(transcript, { childList: true, characterData: true, subtree: true });
  for (let i = 0; i < 24; i++) {
    // 从发出本机控制请求起算，包含传输、服务端提交、React 更新和一次绘制机会。
    const marker = '[perf-' + i + ']';
    const started = performance.now();
    update = { marker, started };
    await post('/emit', i);
    const acknowledged = performance.now() - started;
    await waitFor(() => document.querySelector('.m-transcript__inner > .m-msg:last-child')?.textContent
      .endsWith(marker), '实时文本');
    const observed = performance.now() - started;
    await nextFrame();
    paint.push(performance.now() - started);
    paintTrace.push({ acknowledged, received: update.received, committed: update.committed, observed });
    update = null;
  }
  observer.disconnect();
  const conversationRows = messages();
  await visit(pages[1]);
  await waitFor(() => document.querySelectorAll('.m-review__line').length >= 1000, '千行差异');
  const diffRows = document.querySelectorAll('.m-review__line').length;
  const diff = await scroll('.m-review__scroll');
  let worktrees;
  for (const page of pages.slice(2)) {
    await visit(page);
    if (page.path === '/worktrees') worktrees = await checkWorktreePage(waitFor, calls);
  }
  const newThreadMs = await createThread();
  await post('/done', { timings, interactiveMs, newThreadMs, createTrace, assetBytes, conversationRows, diffRows, conversation, diff, paint, paintTrace, routes, worktrees });
}
if (window.top === window) run().catch(error => post('/done', { error: error.message }));
