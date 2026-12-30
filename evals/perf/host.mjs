import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiveTransport } from '../../apps/web/src/lib/live-transport.ts';

const main = fileURLToPath(new URL('../../apps/server/src/main.ts', import.meta.url));

export function sandbox(directory) {
  return {
    cwd: directory,
    env: {
      HOME: directory, USERPROFILE: directory,
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot,
      LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'empty.gitconfig'),
    },
  };
}

export async function bounded(promise, label, ms = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + '超时')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// 只终止本次启动的子进程。正常退出、启动失败、断言抛错与超时都走同一条清理路径。
export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const closed = once(child, 'exit');
  if (child.connected) child.disconnect();
  else child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  try {
    await bounded(closed, '进程退出', 6000);
  } finally {
    clearTimeout(force);
  }
}

export async function temporary(run) {
  const directory = mkdtempSync(join(tmpdir(), 'marina-perf-'));
  try {
    return await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 每次用新目录启动正式入口。计时包含 Node 加载、首次建表、握手与成功响应。
export async function coldStart(directory) {
  const start = performance.now();
  const child = spawn(process.execPath, [main, '--port', '0', '--data-dir', join(directory, 'db')], {
    ...sandbox(directory), stdio: ['ignore', 'pipe', 'inherit'],
  });
  let client;
  try {
    const url = await bounded(new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error('主服务启动时退出，代码 ' + code)));
      let log = '';
      child.stdout.setEncoding('utf8').on('data', chunk => {
        log += chunk;
        const rpc = /RPC\s+http:\/\/(127\.0\.0\.1:\d+\/rpc)/.exec(log);
        if (rpc) resolve('ws://' + rpc[1]);
      });
    }), '主服务启动');
    client = createLiveTransport({ url });
    const status = await client.call('env.status', {});
    if (status.pid !== child.pid || status.networkAccess) throw new Error('主服务进程或网络状态不符');
    return performance.now() - start;
  } finally {
    client?.dispose();
    await stop(child);
  }
}

export async function withFixture(directory, run) {
  const child = fork(new URL('./fixture.mjs', import.meta.url), [join(directory, 'db')], {
    ...sandbox(directory), execArgv: ['--expose-gc'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  // 请求严格串行。意外退出时立即报错，不等到所有负载超时。
  async function request(message) {
    const reply = new Promise((resolve, reject) => {
      const abort = () => reject(new Error('测试服务提前退出'));
      child.once('exit', abort);
      child.once('error', reject);
      child.once('message', response => {
        child.off('error', reject);
        child.off('exit', abort);
        if (response.error) reject(new Error(response.error));
        else resolve(response.result);
      });
      if (message) child.send(message);
    });
    return bounded(reply, message?.action ?? '测试服务启动', 30000);
  }
  try {
    const url = await request();
    return await run({ request, url: url.replace('http:', 'ws:') + '/rpc', directory });
  } finally {
    await stop(child);
  }
}
