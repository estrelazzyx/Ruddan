#!/usr/bin/env node
// Ruddan 端到端冒烟：从外面把真实的服务端跑一遍，把每一步的预期与实际并排打出来。
//
//   node marina/tests/e2e/smoke.mjs            # 全部跑完，有失败则以非零退出
//   node marina/tests/e2e/smoke.mjs --json     # 机器可读
//
// 只报告，不改任何代码。用的是正式入口 apps/server/src/main.ts、临时的数据目录、随机端口；
// 结束时（包括失败路径）关掉自己起的服务端、删掉临时目录。只连本机回环地址。
import { connectTerminalHost, terminalHostPaths } from '@marina/terminal-host';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MARINA = resolve(HERE, '..', '..');
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const results = [];

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function record(step, expect, actual, pass) {
  results.push({ step, expect, actual, pass });
  if (!process.argv.includes('--json')) console.log(`${pass ? '通过' : '失败'}  ${step}\n      预期：${expect}\n      实际：${actual}`);
}

/** 发一个原始的 HTTP 请求（路径不会被规范化，适合试探目录穿越）。 */
function rawRequest(port, path, method = 'GET') {
  return new Promise((done, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => done({ status: response.statusCode, headers: response.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

// 入口脚本、预加载依赖和样式必须随同一份入口离线可读。缺文件时服务可能返回 HTML，不能只检查状态码。
async function checkOfflineShell(port, root) {
  const worker = await rawRequest(port, '/marina-sw.js');
  const match = /^const shell = (.+);$/m.exec(worker.body);
  const shell = match ? JSON.parse(match[1]) : null;
  const files = Array.from(root.body.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g), m => m[1]);
  const broken = [];
  for (const path of files) {
    const asset = await rawRequest(port, path);
    const mime = path.endsWith('.js') ? 'text/javascript' : 'text/css';
    if (asset.status !== 200 || !asset.body || !asset.headers['content-type']?.startsWith(mime) ||
      !asset.headers['cache-control']?.includes('immutable') || !shell?.files.includes(path)) broken.push(path);
  }
  const ok = root.headers['cache-control'] === 'no-store' && worker.status === 200 &&
    worker.headers['cache-control'] === 'no-store' && shell?.html === root.body && files.some(path => path.endsWith('.js')) &&
    files.some(path => path.endsWith('.css')) && broken.length === 0;
  record('离线入口（FR-REV-11）', '入口与离线版本一致，脚本、预加载依赖及样式可缓存',
    broken.length ? '资源异常 ' + broken.join(', ') : '检查了 ' + files.length + ' 个资源', ok);
  const manifest = await rawRequest(port, '/manifest.webmanifest');
  let app;
  try { app = JSON.parse(manifest.body); } catch { /* 缺失文件可能被单页入口接管。 */ }
  const validIcons = [];
  for (const size of [192, 512]) {
    const path = '/marina-' + size + '.png';
    const asset = await rawRequest(port, path);
    if (app?.icons?.some(icon => icon.src === path && icon.sizes === size + 'x' + size) &&
      shell?.files.includes(path) && asset.status === 200 && asset.body.includes('IHDR') &&
      asset.headers['content-type'] === 'image/png') validIcons.push(path);
  }
  record('手机主屏幕（FR-NTF-02）', 'Ruddan 的网页标题、安装名称、图标与离线入口一致',
    [app?.name, app?.short_name, app?.start_url, ...validIcons].join(' · '),
    app?.name === 'Ruddan' && app?.short_name === 'Ruddan' && app?.id === '/' &&
    root.body.includes('<title>Ruddan</title>') && root.body.includes('rel="manifest" href="/manifest.webmanifest"') &&
    manifest.status === 200 && manifest.headers['content-type']?.startsWith('application/manifest+json') &&
    manifest.headers['cache-control'] === 'no-cache' && shell?.files.includes('/manifest.webmanifest') &&
    app?.start_url === '/#/inbox' && app?.scope === '/' && app?.display === 'standalone' && validIcons.length === 2);
}

function connectWebSocket(url) {
  return new Promise((done, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    const waiters = [];
    let nextId = 0;
    ws.addEventListener('message', (event) => {
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      frames.push(frame);
      // 等待者一直留到它的条件满足为止：中间夹着别的帧（比如一条通知）不能把它带走。
      for (const waiter of [...waiters]) {
        if (!waiter(frame)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
      }
    });
    ws.addEventListener('error', () => reject(new Error(`连不上 ${url}`)));
    ws.addEventListener('open', () => {
      done({
        ws,
        frames,
        /** 等到满足条件的下一帧；超时返回 null。 */
        async next(predicate, timeoutMs = 8000) {
          const existing = frames.find(predicate);
          if (existing) return existing;
          return new Promise((resolveNext) => {
            const timer = setTimeout(() => {
              waiters.splice(waiters.indexOf(waiter), 1);
              resolveNext(null);
            }, timeoutMs);
            const waiter = (frame) => {
              if (!predicate(frame)) return false;
              clearTimeout(timer);
              resolveNext(frame);
              return true;
            };
            waiters.push(waiter);
          });
        },
        async call(method, params, timeoutMs = 8000) {
          const id = ++nextId;
          ws.send(JSON.stringify({ id, method, params }));
          const frame = await this.next((item) => item.id === id, timeoutMs);
          if (!frame) {
            const seen = frames.slice(-6).map((item) => ('method' in item ? `通知 ${item.method}${item.params?.type ? `/${item.params.type}` : ''}` : `应答 id=${item.id}`));
            return { error: { code: 'timeout', message: `${method} 在 ${timeoutMs} 毫秒内没有应答（已收到 ${frames.length} 帧，最后几帧：${seen.join('，')}）` } };
          }
          return frame.error ? { error: frame.error } : { result: frame.result };
        },
        close() {
          ws.close();
        },
      });
    });
  });
}

/** 服务端实际监听在哪些地址上。lsof（macOS、多数 Linux）或 ss（Linux）；都没有时返回 null。 */
function listeningAddresses(pid) {
  for (const [command, args, pattern] of [
    ['lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', String(pid)], /TCP\s+(\S+?):/],
    ['ss', ['-ltnp'], /:(\d+)\s+.*?pid=(\d+)/],
  ]) {
    try {
      const output = execFileSync(command, args, { encoding: 'utf8' });
      if (command === 'ss') {
        const ports = new Set(
          output.split('\n').filter((line) => line.includes(`pid=${pid},`)).map((line) => (/: (\d+|\d+,\d+)?/.exec(line) ?? [])[1]).filter(Boolean),
        );
        return ports.size > 0 ? [...ports].map((port) => `*:${port}`) : null;
      }
      return output.split('\n').map((line) => (pattern.exec(line) ?? [])[1]).filter(Boolean);
    } catch {
      // 没有这个工具，换下一个。
    }
  }
  return null;
}

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'marina-e2e-'));
  const child = spawn(process.execPath, [join(MARINA, 'apps', 'server', 'src', 'main.ts'), '--port', '0', '--data-dir', dataDir], {
    cwd: MARINA,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  const exited = new Promise((done) => child.on('exit', done));
  let connection;

  try {
    // 等启动横幅里出现地址。
    let url = null;
    for (let index = 0; index < 300 && url === null; index += 1) {
      url = (/界面\s+(http:\/\/\S+)/.exec(log) ?? [])[1] ?? null;
      if (url === null) await sleep(100);
    }
    if (!url) {
      record('服务端启动', '在 30 秒内打印出界面地址', `没有等到。输出：\n${log.slice(-1500)}`, false);
      return;
    }
    const port = Number(new URL(url).port);
    const pidLine = (/进程\s+(\d+)/.exec(log) ?? [])[1];
    record('服务端启动', '从正式入口启动，随机端口，临时数据目录', `${url}，进程 ${pidLine}`, true);

    // 1. 只监听回环地址（FR-ENV-05）。
    const addresses = pidLine ? listeningAddresses(Number(pidLine)) : null;
    if (addresses === null) record('监听地址（FR-ENV-05）', '只监听回环地址', '本机没有 lsof / ss，没法确认', false);
    else {
      const offenders = addresses.filter((address) => !LOOPBACK.has(address));
      record('监听地址（FR-ENV-05）', '只监听回环地址', `监听 ${addresses.join('、')}${offenders.length ? `——其中 ${offenders.join('、')} 不是回环地址` : ''}`, offenders.length === 0);
    }

    // 2. 界面或说明页（不是 404）。
    const root = await rawRequest(port, '/');
    const looksRight = root.status === 200 && /<html|Web 界面|Ruddan/i.test(root.body);
    record('GET /', '返回界面，或“界面还没构建”的说明页；不是 404', `HTTP ${root.status}，${root.body.length} 字节，${/<html/i.test(root.body) ? 'HTML' : '非 HTML'}`, looksRight);
    if (existsSync(join(MARINA, 'apps/web/dist/index.html'))) await checkOfflineShell(port, root);

    // 3. 目录穿越拿不到文件。
    const probes = ['/../etc/passwd', '/..%2f..%2fetc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/static/../../../../etc/passwd', '/./..%252f..%252fetc/passwd'];
    const leaked = [];
    const statuses = [];
    let unexpected = [];
    for (const path of probes) {
      const response = await rawRequest(port, path);
      // 拿回来的要么是说明页（与 GET / 相同），要么是拒绝；不该是别的东西。
      const sameAsRoot = response.body === root.body;
      statuses.push(`${path} → ${response.status}${sameAsRoot ? '（说明页）' : response.status === 200 ? '（别的内容！）' : ''}`);
      if (response.body.includes('root:') && response.body.includes('/bin/')) leaked.push(path);
      if (response.status === 200 && !sameAsRoot) unexpected.push(`${path}：${response.body.slice(0, 60)}`);
    }
    record(
      '目录穿越',
      '各种写法都拿不到 /etc/passwd',
      statuses.join('；') + (leaked.length ? `——泄露了：${leaked.join('、')}` : '') + (unexpected.length ? `——返回了别的内容：${unexpected.join('；')}` : ''),
      leaked.length === 0 && unexpected.length === 0,
    );

    // 4. 连接后第一帧是 hello。
    connection = await connectWebSocket(`${url.replace('http:', 'ws:')}/rpc`);
    const hello = await connection.next((frame) => frame.method === 'hello');
    const first = connection.frames[0];
    if (!hello) record('握手', '连接后收到 hello', '8 秒内没有收到 hello', false);
    else {
      record('握手', '第一帧就是 hello，协议版本 1', `第一帧 ${first?.method ?? first}; protocol=${hello.params.protocol}；作用域 ${(hello.params.scopes ?? []).join('、') || '（无）'}`, first === hello && hello.params.protocol === 1);
      record('已实现的方法', '（只记录，不作判断）', `hello.implemented 共 ${(hello.params.implemented ?? []).length} 个：${(hello.params.implemented ?? []).join(' ')}`, true);
    }

    // 5. 不认识的方法明确报错。
    const unknown = await connection.call('no.such.method', {});
    record('未知方法', '返回错误，而不是成功或没有应答', JSON.stringify(unknown), Boolean(unknown.error));

    // 6. 只读方法能用。
    const describe = await connection.call('env.describe', {});
    const described = describe.result;
    record('env.describe', '返回环境信息', described ? `环境 ${described.name ?? ''}，版本 ${described.version ?? ''}` : JSON.stringify(describe), Boolean(described));
    for (const method of ['thread.list', 'inbox.list', 'project.list', 'settings.get']) {
      const response = await connection.call(method, {});
      record(method, '返回结果', JSON.stringify(response).slice(0, 220), Boolean(response.result));
    }

    const welcome = (await connection.call('onboarding.get', {})).result;
    record('onboarding.get', '新环境展示三条使用告知，等待用户主动查找程序', JSON.stringify([welcome?.automatic, welcome?.next, welcome?.disclosure?.length]),
      hello?.params.implemented?.includes('onboarding.firstMessage') && welcome?.automatic === true &&
      welcome.next === 'disclose' && welcome.state === null && welcome.disclosure?.length === 3);

    // 7. 建线程并发一条消息（用的是本机一定有的 node，不需要任何智能体）。
    const paths = (await connection.call('provider.paths', {})).result;
    record('provider.paths', '全新环境自动查找智能体程序', JSON.stringify(paths),
      hello?.params.implemented?.includes('provider.setPath') && Array.isArray(paths?.entries) &&
      paths.entries.every(entry => entry.path === null && entry.valid === null));
    const activity = (await connection.call('activity.list', { limit: 2 })).result;
    record('activity.list', '新环境没有活动记录', JSON.stringify(activity),
      hello?.params.implemented?.includes('activity.list') && Array.isArray(activity?.items) &&
      activity.items.length === 0 && activity.next === null);
    const diag = await connection.call('diagnostics.run', { clientTime: 'invalid' });
    record('diagnostics.run', '诊断已接入且会在执行前拒绝无效时间参数', diag.error?.code ?? '异常结果',
      hello?.params.implemented?.includes('diagnostics.run') && diag.error?.code === 'invalid_params');

    const consent = (await connection.call('usage.settings', {})).result;
    const meter = (await connection.call('usage.summary', {})).result;
    record('usage.summary', '新环境默认只展示 Ruddan，两个智能体都未授权', JSON.stringify([consent?.history, meter?.source]),
      consent?.history?.codex === null && consent?.history?.claude === null && meter?.source === 'marina' &&
      meter.byProvider.length === 0 && meter.limits.length === 0 && meter.scans === undefined);

    const created = await connection.call('thread.create', { driverId: 'pty', command: [process.execPath, '-e', 'console.log("marina-smoke")'], cwd: dataDir, commandId: 'smoke-create' });
    const threadId = created.result?.thread?.id;
    record('thread.create', '建出线程，默认是「监督」模式', created.result ? `线程 ${threadId.slice(0, 8)}，模式 ${created.result.thread.mode}` : JSON.stringify(created), Boolean(threadId) && created.result.thread.mode === 'supervised');
    if (threadId) {
      const subscribe = await connection.call('thread.subscribe', { threadId, fromSeq: 1 });
      record('thread.subscribe', '拿到线程事件', subscribe.result ? `先拿到 ${subscribe.result.events?.length ?? 0} 条` : JSON.stringify(subscribe), Boolean(subscribe.result));
      const sent = await connection.call('thread.send', { threadId, text: '你好', clientMessageId: 'smoke-message' });
      record('thread.send', '被受理', JSON.stringify(sent).slice(0, 220), sent.result?.accepted === true);
      const delivery = await connection.next((frame) =>
        frame.method === 'event' && frame.params?.type === 'thread.event' && frame.params.threadId === threadId &&
        frame.params.payload?.type === 'message.delivery' && frame.params.payload.messageId === 'smoke-message', 15000);
      record('事件流', '收到本线程本条消息的送达确认', delivery?.params.payload.state ?? '15 秒内没有等到事件', delivery?.params.payload.state === 'sent');
      const history = await connection.call('thread.history', { threadId });
      const types = (history.result?.events ?? []).map((event) => event.payload.type);
      record('thread.history', '能看到自己的那条消息', `事件类型：${types.join('、') || JSON.stringify(history)}`, history.result?.events?.some(({ payload }) => payload.type === 'user.message' && payload.messageId === 'smoke-message' && payload.text === '你好') === true);
      const inbox = await connection.call('inbox.list', {});
      record('inbox.list（发消息之后）', '返回结果', `共 ${inbox.result?.summary?.total ?? '?'} 条待办`, Boolean(inbox.result));
    }

    // 8. 另起一个连接，不带任何凭据，直接调写方法：记录服务端怎么处理（配对尚未实现时的现状）。
    const second = await connectWebSocket(`${url.replace('http:', 'ws:')}/rpc`);
    await second.next((frame) => frame.method === 'hello');
    const unauthenticated = await second.call('thread.list', {});
    record('新连接不带任何凭据', '（只记录现状）配对实现之前，本机回环连接拿到的权限', JSON.stringify(unauthenticated).slice(0, 200), true);
    second.close();
  } finally {
    connection?.close();
    child.kill('SIGTERM');
    const guard = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(guard);
    const host = await connectTerminalHost({ paths: terminalHostPaths(dataDir) }).catch(() => null);
    await host?.shutdown();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }

  const failed = results.filter((result) => !result.pass);
  if (process.argv.includes('--json')) console.log(JSON.stringify({ at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 2));
  else console.log(`\n共 ${results.length} 步：通过 ${results.length - failed.length}，失败 ${failed.length}`);
  process.exitCode = failed.length > 0 ? 1 : 0;
}

await main();
