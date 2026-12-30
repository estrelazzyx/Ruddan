import assert from 'node:assert/strict';

// 模拟主机和三个客户端运行在同一台机器上。两端需要同一单调时基，
// 不能各自加上按进程启动时的系统时间推算的 performance.timeOrigin。
export function hostTimeMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

export function deliveryMs(sent, received) {
  const elapsed = received - sent;
  assert.ok(Number.isFinite(sent) && Number.isFinite(received) && Number.isFinite(elapsed) && elapsed >= 0,
    '测量进程时钟未对齐，发送 ' + sent + ' ms，接收 ' + received + ' ms');
  return elapsed;
}
