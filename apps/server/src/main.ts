import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, DEFAULT_PORT, LOOPBACK } from './app.ts';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..', '..', '..');

function webDistExists(): boolean {
  return existsSync(resolve(packageRoot, 'apps', 'web', 'dist', 'index.html'));
}

interface CliOptions {
  port: number;
  dataDir: string;
  staticDir: string | null;
  extraOrigins: string[];
  host: string | null;
  open: boolean;
}

function usage(): string {
  return [
    '用法：node apps/server/src/main.ts [--port <端口>] [--data-dir <目录>] [--allow-origin <来源>] [--host <地址>] [--open]',
    `默认端口 ${DEFAULT_PORT}；默认数据目录是仓库根目录下的 .data；默认只监听 ${LOOPBACK}。`,
  ].join('\n');
}

/** 解析命令行参数。出错时返回一段给人看的说明。 */
function parseArgs(argv: readonly string[]): CliOptions | string {
  const options: CliOptions = {
    port: Number(process.env.MARINA_PORT ?? DEFAULT_PORT),
    dataDir: process.env.MARINA_DATA_DIR ?? resolve(packageRoot, '.data'),
    // 界面还没构建时传 null，服务端会返回一个说明页，而不是 404。
    staticDir: webDistExists() ? resolve(packageRoot, 'apps', 'web', 'dist') : null,
    extraOrigins: (process.env.MARINA_EXTRA_ORIGINS ?? '').split(',').filter((origin) => origin !== ''),
    host: null,
    open: false,
  };
  const take = (flag: string, index: number): string | null => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} 后面需要一个值`);
    return value;
  };
  try {
    for (let index = 0; index < argv.length; index += 1) {
      const flag = argv[index];
      if (flag === '--port') {
        options.port = Number(take(flag, index));
        if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
          throw new Error('--port 必须是 0 到 65535 之间的整数');
        }
        index += 1;
      } else if (flag === '--data-dir') {
        options.dataDir = take(flag, index) as string;
        index += 1;
      } else if (flag === '--allow-origin') {
        options.extraOrigins.push(take(flag, index) as string);
        index += 1;
      } else if (flag === '--host') {
        options.host = take(flag, index);
        index += 1;
      } else if (flag === '--open') {
        options.open = true;
      } else if (flag === '--help' || flag === '-h') {
        return `${usage()}\n`;
      } else {
        throw new Error(`不认识的参数：${flag}`);
      }
    }
  } catch (error) {
    return `${error instanceof Error ? error.message : String(error)}\n\n${usage()}`;
  }
  return options;
}

/** Only open the listener just started by this process. Never connect to an occupied port. */
function openHome(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) return;
  const viewer = process.platform === 'darwin' ? '/usr/bin/open'
    : process.platform === 'win32' ? resolve(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe') : 'xdg-open';
  const child = spawn(viewer, [url], { stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.log('请在浏览器中打开 ' + url));
  child.unref();
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === 'string') {
    console.error(options);
    process.exitCode = 2;
    return;
  }
  // 本机控制面只允许回环地址。远程请求由独立网关核对配对信息和权限。
  if (options.host !== null && options.host !== LOOPBACK && options.host !== 'localhost') {
    console.error(
      `本机服务只监听回环地址（${LOOPBACK}，FR-ENV-05）。\n` +
        '从其他设备访问时，请在主机上打开「共享与访问」，启用远程网关并配对设备。请勿转发本机控制端口。',
    );
    process.exitCode = 2;
    return;
  }

  const app = createApp({
    dataDir: options.dataDir,
    staticDir: options.staticDir,
    extraOrigins: options.extraOrigins,
    remoteOrigins: (process.env.MARINA_REMOTE_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
  });
  let port: number;
  let url: string;
  try {
    ({ port, url } = await app.listen(options.port));
  } catch (err) {
    await app.close();
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    console.error('端口 ' + options.port + ' 已在使用。请先关闭原服务，或指定新的端口和独立数据目录。');
    console.error('npm start -- --port 47120 --data-dir .data/second');
    process.exitCode = 1;
    return;
  }
  const status = app.getStatus();
  const webBuilt = options.staticDir !== null;
  console.log(
    [
      `Ruddan ${status.version} · 环境 ${status.name}（${status.environmentId.slice(0, 8)}）`,
      `界面  ${url}${webBuilt ? '' : '（Web 界面尚未构建：npm run build:web）'}`,
      `RPC   ${url}/rpc`,
      `数据  ${status.dataDir}`,
      `进程  ${status.pid}`,
    ].join('\n'),
  );

  if (options.open && webBuilt) openHome(url);
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

await main();
