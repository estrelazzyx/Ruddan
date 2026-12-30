import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { audit } from '../../.lint/check.mjs';
import { paintStages, webMetrics, webLimits } from './browser.mjs';
import { deliveryMs, hostTimeMs } from './clock.mjs';
import { traffic, verifyDelivery } from './device.mjs';
import { bounded, temporary } from './host.mjs';
import { check, percentile, serverLimits } from './metrics.mjs';
import { pages } from './pages.mjs';

test('DP-13 子进程启动时间相差一分钟也能按同机单调时间比较，负值或缺失样本立即失败', () => {
  const module = JSON.stringify(new URL('./clock.mjs', import.meta.url).href);
  const before = hostTimeMs();
  const atChild = Number(execFileSync(process.execPath, ['--input-type=module', '-e', [
    'Object.defineProperty(performance, "timeOrigin", { value: performance.timeOrigin + 60_000 })',
    'const { hostTimeMs } = await import(' + module + ')',
    'process.stdout.write(String(hostTimeMs()))',
  ].join('\n')], { encoding: 'utf8' }));
  const after = hostTimeMs();
  assert.ok(before <= atChild && atChild <= after);
  assert.equal(deliveryMs(atChild, after), after - atChild);
  assert.equal(deliveryMs(before, before), 0);
  for (const bad of [[5, 4.999], [Infinity, 4], [undefined, 2], [1, NaN], [null, 1]]) {
    assert.throws(() => deliveryMs(...bad), /时钟未对齐/);
  }
});

test('DP-13 实时文字分段保留首条，控制回执和推送互不假定先后，倒序与缺失均失败', () => {
  const totals = Array(24).fill(33);
  totals[0] = 120;
  const publish = Array(24).fill(1.5);
  const trace = Array.from({ length: 24 }, (_, i) => ({
    acknowledged: i % 2 ? 2 : 7, received: 3, committed: 6, observed: 17,
  }));
  const rows = paintStages(totals, trace, publish);
  assert.equal(rows.length, 24);
  assert.deepEqual(rows[0], { publishMs: 1.5, controlMs: 7, socketMs: 3, renderMs: 3, detectionMs: 11, nextFrameMs: 103 });
  assert.equal(rows[1].nextFrameMs, 16);
  assert.throws(() => paintStages(totals, trace.slice(1), publish), /缺少/);
  for (const bad of [{ received: NaN }, { committed: 2 }, { committed: '6' }, { observed: null }, { acknowledged: 19 }, { observed: 36 }]) {
    assert.throws(() => paintStages(totals, trace.map((row, i) => i === 5 ? { ...row, ...bad } : row), publish), /样本 6/);
  }
  const missing = totals.slice();
  delete missing[6];
  assert.throws(() => paintStages(missing, trace, publish), /样本 7/);
  assert.throws(() => paintStages(totals, trace.with(9, null), publish), /样本 10/);
});

test('DP-13 按最近秩求分位数，空集与非有限值不能伪装为零耗时', () => {
  const durations = Array.from({ length: 20 }, (_, i) => 20 - i);
  assert.equal(percentile(durations), 19);
  assert.equal(percentile(durations, 1), 20);
  assert.equal(durations[0], 20);
  for (const input of [[], [NaN], [1, Infinity]]) assert.throws(() => percentile(input));
  assert.throws(() => percentile([1], 0));
});

test('DP-13 严格小于与包含边界分别判定，不能先四舍五入再比较', () => {
  const values = Object.fromEntries(Object.entries(serverLimits).map(([key, [, op, limit]]) =>
    [key, op === '<' ? limit - 0.001 : limit]));
  assert.ok(check(values, serverLimits).every(c => c.pass));
  const failures = { ...values, idleMB: 150.00001, liveMs: 100, eventsPerSecond: 199, coldBytes: undefined,
    replayRows: 501, idleEvents: -1, threadMB: NaN };
  assert.deepEqual(check(failures, serverLimits).filter(c => !c.pass).map(c => c.key).sort(),
    ['coldBytes', 'eventsPerSecond', 'idleEvents', 'idleMB', 'liveMs', 'replayRows', 'threadMB']);
});

test('FR-RMT-20 恢复检查能发现错序、重传、遗漏、内容不符和串台', () => {
  const item = (seq, text, threadId = 'a') => ({ event: { threadId, seq, payload: { type: 'text.delta', text } } });
  const a = item(41, 'offline/a/0/同步消息');
  const b = item(42, 'offline/a/1/同步消息');
  const checkRows = rows => {
    const cursors = new Map([['a', 40]]);
    verifyDelivery(rows, cursors, 'offline', new Map([['a', 2]]));
    return cursors.get('a');
  };
  assert.equal(checkRows([a, b]), 42);
  for (const wrong of [[b, a], [a, a], [a], [], [a, item(42, 'wrong')], [item(41, '', 'b'), b]]) {
    assert.throws(() => checkRows(wrong));
  }
});

test('§7.5 恢复流量计入握手，分页峰值与整次合计分开', () => {
  assert.deepEqual(traffic([{ bytes: 10, rows: 0 }, { bytes: 90001, rows: 500 }, { bytes: 2701, rows: 13 }]),
    { bytes: 92712, rows: 513, maxBytes: 90001, maxRows: 500 });
  assert.throws(() => traffic([]));
});

test('§7.5 所有 Web 路由都必须有传输预算', () => {
  const source = readFileSync(new URL('../../apps/web/src/app/routes.tsx', import.meta.url), 'utf8');
  const paths = Array.from(source.matchAll(/\bpath:\s*['"](\/[^'"]*)['"]/g), m => m[1]);
  assert.deepEqual(pages.map(p => p.path).sort(), paths.sort());
  assert.equal(new Set(paths).size, paths.length);
});

function webSamples() {
  return { interactiveMs: 250, newThreadMs: 25, assetBytes: 650000, conversationRows: 1200, diffRows: 1001,
    routes: Object.fromEntries(pages.map(p => [p.path, { bytes: p.budget, calls: 1,
      directory: p.directoryRow ? { bytes: 700, reused: false } : undefined }])),
    conversation: Array(120).fill(16.7), diff: Array(120).fill(16.7), paint: Array(24).fill(33) };
}

test('§7.5 共享目录计入两个页面的原预算，未收到真实目录或审查待办均不能通过', () => {
  const samples = webSamples();
  const threads = samples.routes['/threads'];
  const review = samples.routes['/review'];
  Object.assign(threads, { bytes: 0, calls: 0 });
  assert.throws(() => webMetrics(samples), /目录响应缺失/);
  threads.directory.reused = true;
  assert.equal(webMetrics(samples)['/threads'], 700);
  assert.equal(webMetrics(samples)['/review'], 8192); // 切页时直接收到的目录不重复计费。
  review.directory.reused = true;
  review.bytes = 8192 - 700;
  assert.equal(webMetrics(samples)['/review'], 8192);
  review.bytes++;
  threads.directory.bytes = 8193;
  assert.deepEqual(check(webMetrics(samples), webLimits).filter(c => !c.pass).map(c => c.key), ['/threads', '/review']);
  review.bytes = 0;
  review.calls = 0;
  assert.throws(() => webMetrics(samples), /审查|review/);
  for (const directory of [undefined, {}, { bytes: 0, reused: true }, { bytes: -1, reused: true }, { bytes: 1, reused: 'yes' }]) {
    threads.directory = directory;
    assert.throws(() => webMetrics(samples), /threads 目录响应缺失/);
  }
});

test('§7.5 浏览器要求完整长会话、千行差异和实际帧数，掉帧会触发门禁', () => {
  const samples = webSamples();
  assert.ok(check(webMetrics(samples), webLimits).every(c => c.pass));
  assert.throws(() => webMetrics({ ...samples, routes: {} }));
  assert.deepEqual(check(webMetrics({ ...samples, newThreadMs: 301 }), webLimits).filter(c => !c.pass).map(c => c.key), ['newThreadMs']);
  assert.throws(() => webMetrics({ ...samples, diffRows: 999 }));
  assert.throws(() => webMetrics({ ...samples, diff: [] }));
  assert.throws(() => webMetrics({ ...samples, paint: Array(24).fill(0) }));
  const dropped = webMetrics({ ...samples, diff: Array(120).fill(33.3) });
  assert.deepEqual(check(dropped, webLimits).filter(c => !c.pass).map(c => c.key), ['diffFps', 'diffP95Ms']);
});

test('性能测试在异常与超时后清理临时目录', async () => {
  let location;
  await assert.rejects(temporary(dir => {
    location = dir;
    return bounded(new Promise(() => {}), '停止', 5);
  }), /停止超时/);
  assert.equal(existsSync(location), false);
});

test('DP-15 行数按文件约束，兼容换行符、末行无换行，旧预算不能移给别的文件', () => temporary(dir => {
  writeFileSync(join(dir, 'a.ts'), 'a\r\n'.repeat(800));
  writeFileSync(join(dir, 'b.ts'), 'b\n'.repeat(800) + 'last');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist', 'bundle.js'), 'x\n'.repeat(900));
  if (process.platform !== 'win32') symlinkSync(join(dir, 'b.ts'), join(dir, 'link.ts'));
  const actual = audit(dir);
  assert.equal(actual.scanned, 2);
  assert.equal(actual.issues[0].line, 801);
  assert.equal(audit(dir, actual.debt).pass, true);
  const wrong = audit(dir, { 'a.ts': { lines: 801 } });
  assert.equal(wrong.issues.length, 2);
  assert.equal(wrong.issues.filter(i => i.stale).length, 1);
}));

test('DP-15 对依赖补丁和新增静态检查豁免逐项报错', () => temporary(dir => {
  mkdirSync(join(dir, 'patches'));
  for (let i = 0; i < 5; i++) writeFileSync(join(dir, 'patches', i + '.patch'), '');
  assert.ok(audit(dir).pass);
  writeFileSync(join(dir, 'patches', '6.diff'), '');
  writeFileSync(join(dir, 'sample.tsx'), ['// @ts-nocheck', '// eslint-disable-next-line',
    'root.inner' + 'HTML = text', 'root.inner' + 'HTML === text'].join('\n'));
  const result = audit(dir);
  assert.deepEqual(result.issues.map(i => i.rule).sort(), ['eslint-disable', 'patches', 'type-suppression', 'unsafe-html']);
  assert.equal(result.debt['sample.tsx']['unsafe-html'], 1);
}));
