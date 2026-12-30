import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createApp } from '../../apps/server/src/app.ts';
import { FakeAdapter } from '../../apps/server/test/fake-adapter.ts';
import { makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { bounded, sandbox, stop, temporary } from './host.mjs';
import { percentile } from './metrics.mjs';
import { pages } from './pages.mjs';
import { prepareWorktrees } from './worktrees.mjs';

export const webLimits = {
  interactiveMs: ['线程页首屏可输入', '<=', 1500, 'ms'],
  newThreadMs: ['点击新建至输入框可用', '<=', 300, 'ms'],
  assetBytes: ['首屏脚本和样式解码大小', '<=', 819200, 'B'],
  paintMs: ['本机实时文字更新 p95', '<', 100, 'ms'],
  conversationFps: ['长会话滚动', '>=', 60, 'fps'],
  diffFps: ['千行差异滚动', '>=', 60, 'fps'],
  conversationP95Ms: ['长会话帧间隔 p95', '<=', 18, 'ms'],
  diffP95Ms: ['千行差异帧间隔 p95', '<=', 18, 'ms'],
  ...Object.fromEntries(pages.map(p => [p.path, [p.name + '下行', '<=', p.budget, 'B']])),
};

function chrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const choices = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const path = choices.find(file => existsSync(file));
  if (!path) throw new Error('请用 CHROME_BIN 指向本机 Chrome 或 Chromium');
  return path;
}

function seed(core, directory) {
  const cwd = makeRepo(directory);
  write(join(cwd, 'src/a.js'), Array.from({ length: 1200 }, (_, i) => 'console.log("第 ' + i + ' 行");\n').join(''));
  core.store.transaction(tx => {
    tx.insertThread({
      id: 'perf', title: '长会话测试', driverId: 'fake', command: [process.execPath], cwd,
      env: null, mode: 'supervised', workspace: 'root', projectRoot: null,
      providerInstanceId: null, model: null, now: Date.now(),
    });
    for (let i = 0; i < 600; i++) {
      tx.appendEvent('perf', { type: 'user.message', followUp: 'send', messageId: 'm-' + i,
        text: '请核对第 ' + i + ' 组的改动。' }, Date.now());
      tx.appendEvent('perf', { type: 'text.delta', text: '第 ' + i + ' 组已完成，测试包含断线恢复与历史翻页。' }, Date.now());
    }
  });
}

export function webMetrics(data) {
  if (data.error) throw new Error(data.error);
  if (data.conversationRows !== 1200 || !(data.diffRows >= 1000)) throw new Error('页面数据量不足');
  const sizes = {};
  for (const { path, required, directoryRow } of pages) {
    const sample = data.routes?.[path];
    const list = sample?.directory;
    if (directoryRow && (!Number.isSafeInteger(list?.bytes) || list.bytes <= 0 || typeof list.reused !== 'boolean' ||
        (!list.reused && list.bytes > sample.bytes))) throw new Error(path + ' 目录响应缺失');
    const reused = directoryRow && list.reused;
    const needsCall = required && !(required === 'thread.list' && reused);
    if (!Number.isSafeInteger(sample?.bytes) || sample.bytes < 0 || !Number.isSafeInteger(sample.calls) ||
        sample.calls < 0 || (needsCall && (!sample.bytes || !sample.calls))) {
      throw new Error(path + ' 下行数据缺失');
    }
    // 复用时把成功读到的目录也计入原预算。切页过程重新读取则已在 bytes 内。
    sizes[path] = sample.bytes + (reused ? list.bytes : 0);
  }
  for (const [series, count] of [[data.paint, 24], [data.conversation, 120], [data.diff, 120]]) {
    if (series?.length !== count || !series.every(n => Number.isFinite(n) && n > 0)) throw new Error('帧或延迟样本无效');
  }
  const fps = gaps => Math.round(gaps.length * 1000 / gaps.reduce((a, b) => a + b, 0));
  return {
    interactiveMs: data.interactiveMs, newThreadMs: data.newThreadMs, assetBytes: data.assetBytes, paintMs: percentile(data.paint),
    conversationFps: fps(data.conversation), diffFps: fps(data.diff),
    conversationP95Ms: percentile(data.conversation), diffP95Ms: percentile(data.diff),
    ...sizes,
  };
}

// 探针只记录进度。预算仍按包括首次更新在内的原始总耗时计算，控制请求回执可以早于或晚于事件。
export function paintStages(totals, trace, commits) {
  if (totals.length !== 24 || trace?.length !== totals.length || commits.length !== totals.length) {
    throw new Error('缺少实时文字分段记录');
  }
  return Array.from(totals, (total, i) => {
    const { acknowledged, received, committed, observed } = trace[i] ?? {};
    if (![total, acknowledged, received, committed, observed, commits[i]].every(Number.isFinite)) {
      throw new Error('实时文字分段缺少有效数值，样本 ' + (i + 1));
    }
    const row = {
      publishMs: commits[i], controlMs: acknowledged, socketMs: received,
      renderMs: committed - received, detectionMs: observed - committed, nextFrameMs: total - observed,
    };
    if (acknowledged > observed || !Object.values(row).every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error('实时文字分段无效，样本 ' + (i + 1) + ' ' + JSON.stringify(row));
    }
    return row;
  });
}

async function browser(directory) {
  const source = new URL('../../apps/web/dist/', import.meta.url);
  if (!existsSync(new URL('index.html', source))) throw new Error('请先运行 npm run build:web');
  const staticDir = join(directory, 'web');
  cpSync(source, staticDir, { recursive: true });
  const fake = new FakeAdapter();
  const app = createApp({ staticDir, dataDir: join(directory, 'db'),
    knownBinaries: [], adapters: new Map([['fake', fake]]) });
  // 只测诊断页首屏的传输，不读取用户登录 Shell 或运行本机智能体。
  app.ctx.discover = async () => ({ servicePath: '/fixture/bin', shellPath: null, findings: [], checkedAt: Date.now() });
  let child, control;
  try {
    seed(app.orchestrator, directory);
    const verifyWorktrees = await prepareWorktrees(app.orchestrator, directory);
    const { url } = await app.listen(0);
    const complete = Promise.withResolvers();
    let emitted = 0;
    const commits = [];
    let browserStartupMs;
    // 临时测试页只可请求有序编号的模拟文本和上报一次计时，不能指定任何业务操作或文件。
    control = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/boot') {
        // 在另一个来源启动干净的浏览器。尚未加载或缓存 Ruddan，下一次导航独立测量 Web 首屏。
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><script>requestAnimationFrame(() => requestAnimationFrame(() => location.replace("' +
          url + '/#/threads/perf")))</script>');
        browserStartupMs = performance.now() - launched;
        return;
      }
      if (req.headers.origin !== url || req.method !== 'POST' || !['/emit', '/done'].includes(req.url)) {
        res.writeHead(403).end();
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', url);
      try {
        let body = '';
        for await (const chunk of req) {
          if (body.length + chunk.length > 16384) throw new Error('测试结果超出上限');
          body += chunk;
        }
        const value = JSON.parse(body);
        if (req.url === '/emit') {
          if (value !== emitted || emitted >= 24) throw new Error('模拟消息顺序异常');
          const before = performance.now();
          app.orchestrator.recordProviderEvent('perf', { type: 'text.delta', text: '[perf-' + emitted++ + ']' });
          commits.push(performance.now() - before);
        } else complete.resolve(value);
        res.writeHead(204).end();
      } catch (error) {
        complete.reject(error);
        res.writeHead(400).end();
      }
    });
    control.listen(0, '127.0.0.1');
    await once(control, 'listening');
    const entry = join(staticDir, 'index.html');
    const script = '<script type="module" src="/perf-probe.mjs?port=' + control.address().port +
      '&amp;program=' + encodeURIComponent(process.execPath) + '"></script>';
    copyFileSync(new URL('./browser-probe.mjs', import.meta.url), join(staticDir, 'perf-probe.mjs'));
    copyFileSync(new URL('./worktree-probe.mjs', import.meta.url), join(staticDir, 'worktree-probe.mjs'));
    copyFileSync(new URL('./pages.mjs', import.meta.url), join(staticDir, 'pages.mjs'));
    writeFileSync(entry, readFileSync(entry, 'utf8').replace('<head>', '<head>' + script));
    const launched = performance.now();
    child = spawn(chrome(), [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
      '--disable-sync', '--use-mock-keychain', '--password-store=basic', '--window-size=1280,880',
      '--user-data-dir=' + join(directory, 'profile'), 'http://127.0.0.1:' + control.address().port + '/boot',
    ], { ...sandbox(directory), stdio: ['ignore', 'ignore', 'pipe'] });
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-600); });
    child.once('error', complete.reject);
    child.once('exit', code => complete.reject(new Error('Chrome 提前退出 ' + code + ' ' + diagnostic)));
    const samples = await bounded(complete.promise, '浏览器测量', 60000);
    const metrics = webMetrics(samples);
    verifyWorktrees();
    const created = app.orchestrator.listThreads().filter(thread => thread.title === '新建输入延迟');
    if (created.length !== 1 || created[0].workspace !== 'root' || created[0].driverId !== 'fake' || fake.sessions.length) {
      throw new Error('期望只创建一个空闲线程且不启动提供方');
    }
    const { paintTrace, ...reported } = samples;
    return { metrics, samples: { ...reported, browserStartupMs, paintStages: paintStages(samples.paint, paintTrace, commits) } };
  } finally {
    if (child) await stop(child);
    control?.close();
    control?.closeAllConnections();
    await app.close();
  }
}

// Web 服务与 Chrome 一样只继承临时 HOME、必要的系统路径和空的 Git 配置。
// 真实的路径解析仍执行，但不能为测试拉起开发者自己的登录 Shell。
export const webSuite = () => temporary(async directory => {
  const options = sandbox(directory);
  options.env.CHROME_BIN = chrome();
  const child = fork(new URL(import.meta.url), [directory], {
    ...options, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  try {
    const reply = await bounded(new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
      child.once('exit', code => reject(new Error('浏览器测试服务提前退出 ' + code)));
    }), 'Web 隔离进程', 100000);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  } finally { await stop(child); }
});

if (import.meta.main && process.send) {
  try { process.send({ result: await browser(process.argv[2]) }); }
  catch (error) { process.send({ error: error.message }); }
}
