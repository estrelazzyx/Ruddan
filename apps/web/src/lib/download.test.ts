import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { canRequestDownload, exportJson } from './download.ts';

function windowFor(t: TestContext, value: object) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value, configurable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
}

it('FR-OPS-04、FR-SEC-06 前台保存响应分别表示成功、用户取消和失败，导出不指定本机路径', async t => {
  const received: unknown[] = [];
  const replies = [true, false, undefined, 'saved'];
  const postMessage = async (message: unknown) => { received.push(message); return replies.shift(); };
  windowFor(t, { __marinaDesktop: true, webkit: { messageHandlers: { marina: { postMessage } } } });
  assert.equal(canRequestDownload(), true);
  const report = '{"paths":"redacted"}\n';
  assert.equal(await exportJson('diagnostics', report), 'saved');
  assert.equal(await exportJson('telemetry', '{}'), 'cancelled');
  await assert.rejects(exportJson('diagnostics', report), /unavailable/);
  await assert.rejects(exportJson('telemetry', '{}'), /unavailable/);
  assert.deepEqual(received, [
    { type: 'diagnostics.save', json: report }, { type: 'telemetry.save', json: '{}' },
    { type: 'diagnostics.save', json: report }, { type: 'telemetry.save', json: '{}' },
  ]);
});

it('FR-RMT-14 仅远程窗口无本机保存入口，旧版桌面应用不将失败降级为页面下载', async t => {
  let calls = 0;
  const host = { __marinaLocalDownloads: false, __marinaDesktop: true,
    webkit: { messageHandlers: { marina: { postMessage: async () => { calls++; return true; } } } } };
  windowFor(t, host);
  for (const native of [true, false]) {
    host.__marinaDesktop = native;
    assert.equal(canRequestDownload(), false);
    await assert.rejects(exportJson('diagnostics', '{}'), /local downloads unavailable/);
    await assert.rejects(exportJson('telemetry', '{}'), /local downloads unavailable/);
  }
  assert.equal(calls, 0);
  host.__marinaLocalDownloads = true;
  host.__marinaDesktop = true;
  Reflect.deleteProperty(host, 'webkit');
  await assert.rejects(exportJson('diagnostics', '{}'), /save unavailable/);
});
