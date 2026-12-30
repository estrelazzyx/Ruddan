/**
 * 本机监听：回环地址上的 HTTP 与 WebSocket。
 *
 * 浏览器里的任何网页都能向 127.0.0.1 发起 WebSocket，而 WebSocket 不受同源策略约束。
 * 所以这里必须自己核对 Host 和 Origin，否则一个恶意网页就能驱动本机上的智能体。
 * Host 只认回环地址，顺带挡住 DNS 重绑定。这一层的信任来自“坐在机器前面的人”，所以连接持有全部作用域。
 *
 * 从别的设备来的连接不走这里，走 remote/gateway.ts：那边要先握手。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { LOCAL_CONNECTION_SCOPES, PROTOCOL_VERSION, RpcError } from '@marina/contracts';
import { EventConnection, helloFrame } from './connection.ts';
import { createRequire } from 'node:module';
import type { localServices } from './local-services.ts';
import { botWebhook } from './im/http.ts';
import type { AppContext } from './rpc.ts';
import { dispatch, IMPLEMENTED_METHODS } from './rpc.ts';
import { createStaticHandler, resolveStaticDir } from './static.ts';
import { FrameError, parseFrame } from './wire.ts';

const load = createRequire(import.meta.url);

export interface TransportOptions {
  subscribe: ReturnType<typeof localServices>['subscribe'];
  ctx: AppContext;
  /** 已构建的 Web 界面目录。没有时返回一个说明页。 */
  staticDir: string | null;
  /** 额外放行的 Origin，只用于开发服务器（例如 Vite 的地址）。 */
  extraOrigins: readonly string[];
}

export interface Transport {
  server: Server;
  close(): Promise<void>;
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_PAYLOAD = 1 << 20;
/** POST /api/rpc 的请求体上限。 */
const MAX_BODY = 1 << 20;

function isTrusted(req: IncomingMessage, extraOrigins: ReadonlySet<string>): boolean {
  const host = req.headers.host;
  if (typeof host !== 'string' || !LOOPBACK_HOSTNAMES.has(hostnameOf(host))) return false;
  const origin = req.headers.origin;
  // 不是浏览器发来的请求没有 Origin。
  if (origin === undefined) return true;
  return origin === `http://${host}` || extraOrigins.has(origin);
}

function hostnameOf(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']'));
  const colon = host.indexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

function respondText(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  respondText(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

function pathOf(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return null;
  }
}

/** 把一次调用的结果或错误写成一次 HTTP 响应。 */
async function respondCall(res: ServerResponse, promise: Promise<unknown>): Promise<void> {
  try {
    respondJson(res, 200, { result: await promise });
  } catch (error) {
    if (error instanceof RpcError) {
      respondJson(res, 200, { error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
      return;
    }
    console.error('[marina] 处理请求时出错：', error);
    respondJson(res, 200, { error: { code: 'internal', message: '服务端内部错误' } });
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createTransport(options: TransportOptions): Transport {
  const { ctx } = options;
  const extraOrigins = new Set(options.extraOrigins);
  const serveStatic = createStaticHandler(resolveStaticDir(options.staticDir));
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const connections = new Set<EventConnection>();

  const server = createServer((req, res) => {
    if (!isTrusted(req, extraOrigins)) {
      respondText(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const pathname = pathOf(req);
    if (pathname === null) {
      respondText(res, 400, 'text/plain; charset=utf-8', 'Bad Request');
      return;
    }
    const readable = req.method === 'GET' || req.method === 'HEAD';
    if (pathname.startsWith('/api/hooks/') || pathname.startsWith('/api/im/')) {
      try {
        if (pathname.startsWith('/api/hooks/')) {
          const { triggerWebhook } = load('./triggers/webhook.ts') as typeof import('./triggers/webhook.ts');
          void triggerWebhook(ctx.triggers, req, res);
        } else {
          void botWebhook(ctx.bots, req, res);
        }
      } catch {
        // 本机停止期间，尚未关闭的监听器仍可能接到回调。不要为它启动新服务。
        req.resume();
        res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' }).end();
      }
      return;
    }
    if (pathname === '/api/status') {
      if (!readable) {
        respondText(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
        return;
      }
      respondJson(res, 200, ctx.getStatus());
      return;
    }
    if (pathname === '/api/rpc') {
      void onHttpRpc(req, res, extraOrigins);
      return;
    }
    if (pathname === '/rpc') {
      respondJson(res, 426, { error: 'upgrade_required', message: '请用 WebSocket 连接 /rpc' });
      return;
    }
    if (!readable) {
      respondText(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    serveStatic(res, pathname);
  });

  /**
   * 本机的一次性调用，给脚本与命令行用：POST /api/rpc，请求体 { method, params }，响应 { result } 或 { error }。
   * 只在回环监听上有。浏览器里的网页发不出这种请求：来源不是本页的拒收；内容类型必须是 JSON，
   * 而跨源的 JSON 请求会先发预检，这里不答预检。没有订阅，调完即止。
   */
  const onHttpRpc = async (req: IncomingMessage, res: ServerResponse, trusted: ReadonlySet<string>): Promise<void> => {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (req.method !== 'POST') {
      respondText(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    if (origin !== undefined && (typeof host !== 'string' || !(origin === `http://${host}` || trusted.has(origin)))) {
      respondText(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    if (typeof req.headers['content-type'] !== 'string' || !/^application\/json\s*(;|$)/i.test(req.headers['content-type'])) {
      respondText(res, 415, 'text/plain; charset=utf-8', 'Content-Type 必须是 application/json');
      return;
    }
    let body: Buffer;
    try {
      body = await readBody(req);
    } catch {
      respondText(res, 413, 'text/plain; charset=utf-8', 'Payload Too Large');
      return;
    }
    let call: { method?: unknown; params?: unknown };
    try {
      call = JSON.parse(body.toString('utf8')) as { method?: unknown; params?: unknown };
    } catch {
      respondJson(res, 400, { error: { code: 'invalid_request', message: '不是合法的 JSON' } });
      return;
    }
    if (typeof call !== 'object' || call === null || typeof call.method !== 'string' || call.method.length === 0) {
      respondJson(res, 400, { error: { code: 'invalid_request', message: '请求体需要字符串 method' } });
      return;
    }
    // 每次调用各算一条本机连接：持有全部作用域，用完即弃。
    const connection = new EventConnection(ctx.orchestrator, () => {}, { scopes: LOCAL_CONNECTION_SCOPES });
    try {
      await respondCall(res, dispatch(ctx, connection, call.method, call.params));
    } finally {
      connection.dispose();
    }
  };

  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = pathOf(req);
    if (pathname !== '/rpc' || !isTrusted(req, extraOrigins)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  const sendWith = (ws: WebSocket) => (message: unknown): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };

  const handle = async (ws: WebSocket, connection: EventConnection, data: Buffer, isBinary: boolean): Promise<void> => {
    const send = sendWith(ws);
    if (isBinary) {
      ws.close(1003, '只接受文本帧');
      return;
    }
    let request: ReturnType<typeof parseFrame>;
    try {
      request = parseFrame(data.toString('utf8'));
    } catch (error) {
      if (error instanceof FrameError) {
        send({ id: 0, error: error.body });
        return;
      }
      throw error;
    }
    try {
      send({ id: request.id, result: await dispatch(ctx, connection, request.method, request.params) });
    } catch (error) {
      if (error instanceof RpcError) {
        send({ id: request.id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
        return;
      }
      console.error('[marina] 处理请求时出错：', error);
      send({ id: request.id, error: { code: 'internal', message: '服务端内部错误' } });
    }
  };

  wss.on('connection', (ws: WebSocket) => {
    const send = sendWith(ws);
    const connection = new EventConnection(ctx.orchestrator, send, { scopes: LOCAL_CONNECTION_SCOPES });
    const unsubscribe = options.subscribe(type => send({ method: 'event', params: { type } }));
    connections.add(connection);
    const status = ctx.getStatus();
    ws.send(
      JSON.stringify(
        helloFrame({
          protocol: PROTOCOL_VERSION,
          version: status.version,
          environmentId: status.environmentId,
          name: status.name,
          scopes: connection.scopes,
          sessionId: null,
          implemented: IMPLEMENTED_METHODS,
        }),
      ),
    );
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      void handle(ws, connection, data, isBinary);
    });
    ws.on('close', () => {
      unsubscribe();
      connection.dispose();
      connections.delete(connection);
    });
    // 连接层面的错误由 close 事件收尾。
    ws.on('error', () => {});
  });

  return {
    server,
    close: () =>
      new Promise<void>((done) => {
        for (const connection of connections) connection.dispose();
        connections.clear();
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
