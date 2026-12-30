/**
 * 已构建的 Web 界面的静态文件服务。本机监听与远程网关共用：手机浏览器要从远程网关把界面加载下来（FR-RMT-01）。
 * 只读；路径必须落在静态目录里面，不能借 URL 读到别的文件。
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
]);

function respondText(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function fallbackPage(url: string): string {
  const safe = url.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return [
    '<!doctype html>',
    '<html lang="zh-CN"><meta charset="utf-8"><title>Ruddan</title>',
    '<style>body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:12vh auto;padding:0 1.5rem;color:#1c1c1e}code{background:#f2f2f7;padding:2px 6px;border-radius:4px}</style>',
    '<h1>Ruddan 服务端已在运行</h1>',
    `<p>地址：<code>${safe}</code>（RPC 在 <code>/rpc</code>，走 WebSocket）。</p>`,
    '<p>Web 界面还没有构建。在仓库根目录执行 <code>npm run build:web</code> 后刷新即可。</p>',
    '</html>',
  ].join('\n');
}

/** 返回界面目录；没有构建过界面时为 null。 */
export function resolveStaticDir(staticDir: string | null): string | null {
  return staticDir !== null && existsSync(join(staticDir, 'index.html')) ? resolve(staticDir) : null;
}

/** 取静态文件的处理器。pathname 是 URL 里的路径；带百分号编码的写法解不开时按坏请求处理。 */
export function createStaticHandler(staticDir: string | null): (res: ServerResponse, pathname: string) => void {
  return (res, pathname) => {
    if (staticDir === null) {
      respondText(res, 200, 'text/html; charset=utf-8', fallbackPage(`http://${res.req?.headers.host ?? '127.0.0.1'}`));
      return;
    }
    let relative: string;
    try {
      relative = decodeURIComponent(pathname);
    } catch {
      respondText(res, 400, 'text/plain; charset=utf-8', 'Bad Request');
      return;
    }
    let file = resolve(staticDir, `.${relative}`);
    if (file !== staticDir && !file.startsWith(staticDir + sep)) {
      respondText(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    // 单页应用：找不到的路径都回到 index.html。
    if (!existsSync(file) || !statSync(file).isFile()) file = resolve(staticDir, 'index.html');
    if (!existsSync(file)) {
      respondText(res, 404, 'text/plain; charset=utf-8', 'Not Found');
      return;
    }
    res.writeHead(200, {
      'content-type': CONTENT_TYPES.get(extname(file)) ?? 'application/octet-stream',
      'content-length': statSync(file).size,
      'cache-control': (file.endsWith('index.html') || file.endsWith('marina-sw.js')) ? 'no-store' :
        (file.endsWith('.webmanifest') || /marina-(192|512)\.png$/.test(file)) ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    createReadStream(file).pipe(res);
  };
}
