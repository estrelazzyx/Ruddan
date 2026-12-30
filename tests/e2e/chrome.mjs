// 只管本测试启动的无头浏览器。使用子进程管道和空白配置，既不开调试端口也不连接现有窗口。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bounded, sandbox, stop } from '../../evals/perf/host.mjs';

export async function until(check, label, ms = 10000) {
  const end = performance.now() + ms;
  do {
    if (await check()) return;
    await delay(20);
  } while (performance.now() < end);
  throw new Error(label + '超时');
}

function executable() {
  const path = process.env.CHROME_BIN ?? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(file => existsSync(file));
  if (!path) throw new Error('请用 CHROME_BIN 指向 Chrome 或 Chromium');
  return path;
}

// 隔离的跨站 iframe 由另一个渲染进程绘制。此类测试须让进程和页面使用相同的像素比例。
export function chrome(directory, { deviceScaleFactor } = {}) {
  const child = spawn(executable(), [
    '--headless', ...(deviceScaleFactor ? ['--force-device-scale-factor=' + deviceScaleFactor] : []), '--remote-debugging-pipe', '--user-data-dir=' + join(directory, 'profile'),
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--disable-sync', '--use-mock-keychain', '--password-store=basic', '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank',
  ], { ...sandbox(directory), stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const waiting = new Map();
  const finishedDownloads = [];
  let next = 0;
  let closed;
  function fail(error) {
    closed ??= error;
    for (const { reject } of waiting.values()) reject(closed);
    waiting.clear();
  }
  child.once('error', fail);
  child.once('exit', () => fail(new Error('Chrome 进程退出')));
  child.stdio[3].on('error', fail);
  child.stdio[4].on('error', fail);
  let pending = '';
  child.stdio[4].setEncoding('utf8').on('data', chunk => {
    const packets = (pending + chunk).split('\0');
    pending = packets.pop();
    for (const packet of packets) {
      const { id, error, result, method, params } = JSON.parse(packet);
      if (method === 'Browser.downloadProgress' && params.state !== 'inProgress') finishedDownloads.push(params);
      const request = waiting.get(id);
      if (!request) continue;
      if (error) request.reject(new Error(request.method + ' 失败，错误码 ' + error.code));
      else request.resolve(result);
    }
  });
  async function send(method, params = {}, sessionId) {
    if (closed) throw closed;
    const id = ++next;
    const request = Promise.withResolvers();
    waiting.set(id, { ...request, method });
    try {
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      // 首个标签页还要等待独立浏览器进程启动。页面操作和业务同步仍使用各自的原有时限。
      return await bounded(request.promise, method, method === 'Target.createTarget' ? 30000 : 10000);
    } finally { waiting.delete(id); }
  }
  async function page(url, mobile = false, viewport = {}) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call('Emulation.setDeviceMetricsOverride', {
      width: viewport.width ?? (mobile ? 375 : 1280), height: viewport.height ?? (mobile ? 812 : 880),
      mobile, deviceScaleFactor: deviceScaleFactor ?? (mobile ? 2 : 1),
    });
    if (viewport.colorScheme) await call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: viewport.colorScheme }],
    });
    if (mobile) await call('Emulation.setTouchEmulationEnabled', { enabled: true });
    if (viewport.beforeLoad) {
      await call('Page.enable');
      await call('Page.addScriptToEvaluateOnNewDocument', { source: '(' + viewport.beforeLoad.toString() + ')()' });
    }
    await call('Page.navigate', { url });
    async function evaluate(fn, ...args) {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const { result, exceptionDetails } = await call('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (exceptionDetails) throw new Error('浏览器操作未完成：' + (fn.name || '页面检查'));
      return result.value;
    }
    const wait = (fn, label, ms) => until(() => evaluate(fn), label, ms);
    const visible = selector => wait(() => document.readyState !== 'loading', '页面载入')
      .then(() => until(() => evaluate(s => !!document.querySelector(s)?.getClientRects().length, selector), selector));
    const activate = () => call('Page.bringToFront');
    async function fill(selector, text) {
      await activate();
      await visible(selector);
      await evaluate(s => document.querySelector(s).focus(), selector);
      await call('Input.insertText', { text });
    }
    async function click(selector) {
      // Chrome 不向后台标签稳定投递触摸事件。模拟切换设备后先激活目标页面。
      await activate();
      await visible(selector);
      let point;
      // 等待浮层让开后执行真实点击，不穿过网络错误提示直接调用 DOM click。
      await until(async () => {
        point = await evaluate(async (s, touch) => {
          const el = document.querySelector(s);
          if (!el || el.disabled) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          // 刚切回的手机页可能仍用上一帧的滚动位置处理触摸。等滚动绘制，定位变化时重新取点。
          const before = el.getBoundingClientRect();
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          const { x, y, width, height } = el.getBoundingClientRect();
          if (!el.isConnected || el.disabled || x !== before.x || y !== before.y ||
              width !== before.width || height !== before.height) return null;
          const pos = { x: x + width / 2, y: y + height / 2 };
          if (!el.contains(document.elementFromPoint(pos.x, pos.y))) return null;
          if (!touch || !window.visualViewport) return pos;
          // DOM 矩形基于布局视口，触摸事件基于当前可视视口。
          const view = window.visualViewport;
          const px = pos.x - view.offsetLeft, py = pos.y - view.offsetTop;
          if (px < 0 || py < 0 || px >= view.width || py >= view.height) return null;
          return { x: px * view.scale, y: py * view.scale };
        }, selector, mobile);
        return point;
      }, '点击 ' + selector);
      if (mobile) {
        await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await call('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
        }
      }
    }
    // 使用浏览器实际鼠标事件，覆盖 HTML 拖放处理与卡片中链接的默认拖动。
    async function drag(source, destination, fraction = 0.5) {
      await activate();
      await visible(source);
      await visible(destination);
      const [start,end] = await evaluate((from,to,ratio) => [from,to].map((selector,i)=>{
        const el=document.querySelector(selector);
        const b=el.getBoundingClientRect();
        const x=b.left+b.width/2, y=b.top+b.height*(i?ratio:0.5);
        if (!el.contains(document.elementFromPoint(x,y))) throw new Error('拖放区域不可达');
        return {x,y};
      }),source,destination,fraction);
      const mouse = (type,point,buttons) => call('Input.dispatchMouseEvent',{type,...point,buttons,button:'left',clickCount:1});
      await mouse('mouseMoved',start,0);
      await mouse('mousePressed',start,1);
      try {
        for (let step=1;step<=10;step++) await mouse('mouseMoved',{
          x:start.x+(end.x-start.x)*step/10,y:start.y+(end.y-start.y)*step/10,
        },1);
      } finally { await mouse('mouseReleased',end,0); }
    }
    // 直接按可视视口坐标触摸，例如点原生对话框的遮罩。元素交互仍走 click 的可达性检查。
    async function tap(x, y) {
      await activate();
      await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    const network = offline => call('Network.emulateNetworkConditions', {
      offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
    async function press(name, { shift = false, control = false } = {}) {
      const keys = { Tab: 9, Enter: 13, Escape: 27, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
      if (!Object.hasOwn(keys, name) && !/^[a-z]$/.test(name)) throw new Error('只支持 Tab、Enter、Escape、Home、End、方向键和小写英文字母');
      const code = name.length === 1 ? 'Key' + name.toUpperCase() : name;
      const windowsVirtualKeyCode = keys[name] ?? name.toUpperCase().charCodeAt(0);
      const key = { key: name, code, modifiers: (shift ? 8 : 0) | (control ? 2 : 0), windowsVirtualKeyCode };
      await call('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: control || name === 'Escape' || name === 'Home' || name === 'End' || name.startsWith('Arrow') ? '' : name === 'Enter' ? '\r' : name });
      await call('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    }
    async function compose(text, result) {
      await call('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await call('Input.insertText', { text: result });
    }
    const screenshot = async () => Buffer.from((await call('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    // 走浏览器的实际历史记录，覆盖同地址的弹窗及跨路由的后退、前进。
    async function travel(delta) {
      await activate();
      const { currentIndex, entries } = await call('Page.getNavigationHistory');
      const target = entries[currentIndex + delta];
      if (!target) throw new Error('目标历史记录不存在');
      await call('Page.navigateToHistoryEntry', { entryId: target.id });
      await until(async () => (await call('Page.getNavigationHistory')).currentIndex === currentIndex + delta, '浏览器完成历史切换');
    }
    const back = () => travel(-1);
    const forward = () => travel(1);
    return { back, forward, evaluate, wait, visible, fill, click, tap, drag, network, press, compose, activate, screenshot };
  }
  async function downloads() {
    const downloadPath = join(directory, 'downloads');
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath, eventsEnabled: true });
    // 浏览器会先创建空的目标文件。收到完成事件后才可读取或重命名。
    return {
      directory: downloadPath,
      async next() {
        await until(() => finishedDownloads.length > 0, '浏览器完成下载');
        const event = finishedDownloads.shift();
        if (event.state !== 'completed') throw new Error('下载未完成');
        return event.receivedBytes;
      },
    };
  }
  return { page, downloads, close: () => stop(child) };
}
