/**
 * 远程网关（FR-RMT-03 到 07、09、10；FR-ENV-05；FR-SEC-07）。
 *
 * 默认不监听：只有用户在设置里明确开启“网络访问”（要二次确认）之后才起来。它和本机监听是两个口子：
 * - 本机监听只绑回环地址。坐在机器前面的人本来就持有全部作用域。
 * - 这里是给别的设备用的。连上来的连接什么都不能做，直到用一次性票据换到一条会话（session.open）。
 *
 * 三条硬规矩（FR-RMT-06、07）：
 * - 握手前的连接只能调白名单里的方法；调白名单之外的就断开。
 * - 10 秒内没完成握手就断开；握手前的单帧有大小上限；同时等待握手的连接有数量上限。
 * - 吊销立刻断开对应的连接；之后每次调用再核一次会话是否仍然有效，所以“断开”与“处理调用”赛跑也不会放行。
 *
 * 授权从来不从 Host 或 Origin 推出来。这两项只用来挡误入的网页（它们本来就拿不到票据）。
 * 通道是明文的：经 TLS 配对得到的会话不能降级到这里，由鉴权包按连接的通道事实拒绝。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { CLOSE_CODES, RpcError, type ServerHello, type SessionInfo } from '@marina/contracts';
import { isLoopbackHostname, type RevocationEvent, type TransportFacts } from '@marina/remote-auth';
import type { Orchestrator } from '../orchestrator/index.ts';
import { EventConnection, helloFrame } from '../connection.ts';
import { createStaticHandler } from '../static.ts';
import { dispatch, IMPLEMENTED_METHODS, type AppContext } from '../rpc.ts';
import { BOOTSTRAP_METHODS, HANDSHAKE_TIMEOUT_MS, MAX_PENDING_HANDSHAKES, PRE_AUTH_FRAME_LIMIT } from './policy.ts';
import { parseFrame, FrameError } from '../wire.ts';

/** 握手之后隔多久记一次活动（顺延闲置期限）。不必每次调用都写库。 */
const TOUCH_INTERVAL_MS = 60_000;
/** 关闭时给对方多久自己断开，之后直接掐断。 */
const CLOSE_GRACE_MS = 500;

export interface GatewayOptions {
  ctx: AppContext;
  /** 已构建的界面目录；手机浏览器从这里加载界面。没有时是一个说明页。 */
  staticDir: string | null;
  /** 绑定地址。正式运行监听所有网卡；测试里必须是回环地址。 */
  bind: string;
  port: number;
  /** 额外放行的 Origin，只用于开发服务器。 */
  extraOrigins?: readonly string[];
  now?: () => number;
  /** 定时器，测试里可以换成假的。 */
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** 一条远程连接。握手通过之前什么都不能做；之后按它的会话鉴权。 */
class RemoteConnection extends EventConnection {
  /** 还没完成握手。 */
  pending: true | undefined = true;
  sessionId: string | undefined;
  /** 握手通过时通知网关（撤掉限时、改记账）。 */
  onAdopted: ((session: SessionInfo) => void) | null = null;
  readonly transport: { facts: TransportFacts; source: string };

  constructor(orchestrator: Orchestrator, send: (message: unknown) => void, transport: { facts: TransportFacts; source: string }) {
    super(orchestrator, send, { scopes: [] });
    this.transport = transport;
  }

  override adopt(session: SessionInfo): void {
    super.adopt(session);
    this.sessionId = session.id;
    this.pending = undefined;
    this.onAdopted?.(session);
  }
}

interface Peer {
  ws: WebSocket;
  conn: RemoteConnection;
  timer: unknown;
  lastTouch: number;
}

/**
 * 来源地址：只用来看得懂、用来计数，不参与授权。
 * 令牌与票据在帧里，不在地址里，所以这个地址可以进日志（FR-SEC-03）。
 */
function sourceOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** Origin 只用来挡误入的网页，不是授权。没有 Origin 的不是浏览器，照常。 */
function originAllowed(req: IncomingMessage, extraOrigins: ReadonlySet<string>): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  const host = req.headers.host;
  if (typeof host !== 'string') return false;
  return origin === `http://${host}` || origin === `https://${host}` || extraOrigins.has(origin);
}

export class RemoteGateway {
  private readonly ctx: AppContext;
  private readonly staticHandler: (res: ServerResponse, pathname: string) => void;
  private readonly bind: string;
  private readonly port: number;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly extraOrigins: ReadonlySet<string>;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private listeningPort: number | null = null;
  private readonly peers = new Set<Peer>();
  private readonly stopRevocation: () => void;

  constructor(options: GatewayOptions) {
    this.ctx = options.ctx;
    this.staticHandler = createStaticHandler(options.staticDir);
    this.bind = options.bind;
    this.port = options.port;
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        handle.unref();
        return handle;
      });
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.extraOrigins = new Set(options.extraOrigins ?? []);
    this.stopRevocation = options.ctx.auth.onRevocation((event) => this.revoke(event));
  }

  /** 现在监听着哪个端口；没在监听时为 null。 */
  get address(): { port: number } | null {
    return this.listeningPort === null ? null : { port: this.listeningPort };
  }

  /** 还在等握手的连接数。 */
  get pendingHandshakes(): number {
    let count = 0;
    for (const peer of this.peers) {
      if (peer.conn.pending === true) count += 1;
    }
    return count;
  }

  /** 握手通过的连接数。 */
  get authenticated(): number {
    return this.peers.size - this.pendingHandshakes;
  }

  /** 起来。已经起来了就不重复起。 */
  listen(): Promise<{ port: number; url: string }> {
    if (this.server !== null) return Promise.resolve(this.describe());
    const server = createServer((req, res) => this.onHttp(req, res));
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    });
    server.on('upgrade', (req, socket, head) => {
      const pathname = pathOf(req);
      // 不看 Host 是不是回环：远程设备连的是这台机器的局域网地址。授权来自握手，不来自这两项。
      if (pathname !== '/rpc' || !originAllowed(req, this.extraOrigins)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });
    wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.server = server;
    this.wss = wss;
    return new Promise((resolvePromise, reject) => {
      const onError = (error: Error): void => {
        this.server = null;
        this.wss = null;
        reject(error);
      };
      server.once('error', onError);
      server.listen(this.port, this.bind, () => {
        server.removeListener('error', onError);
        const address = server.address();
        this.listeningPort = typeof address === 'object' && address !== null ? address.port : this.port;
        resolvePromise(this.describe());
      });
    });
  }

  /** 停下：断开所有远程连接。本机监听不受影响。 */
  close(): Promise<void> {
    const server = this.server;
    const wss = this.wss;
    this.server = null;
    this.wss = null;
    this.listeningPort = null;
    for (const peer of this.peers) this.drop(peer, CLOSE_CODES.SERVER_SHUTDOWN, '服务端正在关闭');
    this.peers.clear();
    return new Promise((done) => {
      if (server === null || wss === null) {
        done();
        return;
      }
      wss.close();
      server.close(() => done());
      server.closeAllConnections();
    });
  }

  dispose(): void {
    this.stopRevocation();
  }

  private describe(): { port: number; url: string } {
    // security-allow(public-bind): 将通配地址替换成可读提示，仅用于显示，未发起监听。
    const shown = this.bind === '0.0.0.0' || this.bind === '::' ? '<这台机器的地址>' : this.bind;
    return { port: this.listeningPort ?? this.port, url: `http://${shown}:${this.listeningPort ?? this.port}` };
  }

  private onHttp(req: IncomingMessage, res: ServerResponse): void {
    const pathname = pathOf(req);
    if (pathname === null) {
      respond(res, 400, 'text/plain; charset=utf-8', 'Bad Request');
      return;
    }
    // 这里只给界面文件。状态接口带着本机路径与进程号，只在回环监听上有。
    if (pathname === '/api/status' || pathname.startsWith('/api/')) {
      respond(res, 404, 'text/plain; charset=utf-8', 'Not Found');
      return;
    }
    if (pathname === '/rpc') {
      respond(res, 426, 'application/json; charset=utf-8', JSON.stringify({ error: 'upgrade_required', message: '请用 WebSocket 连接 /rpc' }));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      respond(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed');
      return;
    }
    this.staticHandler(res, pathname);
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    // 上限只数还在等握手的：已经握手通过的连接不占位置。
    if (this.pendingHandshakes >= MAX_PENDING_HANDSHAKES) {
      ws.on('error', () => {});
      ws.close(CLOSE_CODES.UNAUTHORIZED, '等待握手的连接太多，请稍后再试');
      return;
    }
    const send = (message: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    const address = sourceOf(req);
    const conn = new RemoteConnection(this.ctx.orchestrator, send, {
      // 经 TLS 反向代理转过来的连接这里看不出来，一律按明文算：从严，不会把明文连接当成加密的。
      facts: { loopback: isLoopbackHostname(address.replace(/^::ffff:/, '')), tls: false },
      source: address,
    });
    const peer: Peer = { ws, conn, timer: null, lastTouch: this.now() };
    this.peers.add(peer);
    peer.timer = this.setTimer(() => {
      if (conn.pending === true) ws.close(CLOSE_CODES.UNAUTHORIZED, '握手超时：请在 10 秒内完成配对或交出票据');
    }, HANDSHAKE_TIMEOUT_MS);
    conn.onAdopted = () => {
      if (peer.timer !== null) this.clearTimer(peer.timer);
      peer.timer = null;
      peer.lastTouch = this.now();
    };
    // 第一次 hello：什么都不能做。握手通过后再发一次，带这条连接真正的作用域。
    send(this.hello(conn, null));
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      void this.onFrame(peer, data, isBinary);
    });
    ws.on('close', () => this.forget(peer));
    ws.on('error', () => {});
  }

  private hello(conn: RemoteConnection, sessionId: string | null): { method: 'hello'; params: ServerHello } {
    const status = this.ctx.getStatus();
    return helloFrame({
      protocol: status.protocol,
      version: status.version,
      environmentId: status.environmentId,
      name: status.name,
      scopes: conn.scopes,
      sessionId,
      implemented: IMPLEMENTED_METHODS,
    });
  }

  private async onFrame(peer: Peer, data: Buffer, isBinary: boolean): Promise<void> {
    if (!this.peers.has(peer) || peer.ws.readyState !== peer.ws.OPEN) return;
    const { ws, conn } = peer;
    const send = (message: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    if (isBinary) {
      ws.close(1003, '只接受文本帧');
      return;
    }
    if (conn.pending === true && data.length > PRE_AUTH_FRAME_LIMIT) {
      ws.close(CLOSE_CODES.UNAUTHORIZED, '握手前的消息太大');
      return;
    }
    let frame: ReturnType<typeof parseFrame>;
    try {
      frame = parseFrame(data.toString('utf8'));
    } catch (error) {
      if (error instanceof FrameError) {
        send({ id: 0, error: error.body });
        return;
      }
      throw error;
    }
    if (conn.pending === true && !BOOTSTRAP_METHODS.has(frame.method)) {
      send({ id: frame.id, error: { code: 'unauthorized', message: '这条连接还没有完成握手，只能调用白名单里的方法' } });
      ws.close(CLOSE_CODES.UNAUTHORIZED, '握手前只能调用白名单里的方法');
      return;
    }
    if (conn.pending !== true) {
      // 第一层核对：这条会话此刻还有效吗（没被吊销、没闲置过期）。作用域由 dispatch 按方法逐个核对。
      if (conn.sessionId === undefined || !this.ctx.auth.isSessionValid(conn.sessionId)) {
        send({ id: frame.id, error: { code: 'unauthorized', message: '会话已失效，请重新配对' } });
        this.drop(peer, CLOSE_CODES.REVOKED, '会话已失效');
        return;
      }
      const now = this.now();
      // 空闲页用公开的环境描述做连通性探测，不能因此延长设备的闲置期限。
      if (frame.method !== 'env.describe' && now - peer.lastTouch >= TOUCH_INTERVAL_MS) {
        peer.lastTouch = now;
        this.ctx.auth.touch(conn.sessionId);
      }
    }
    const handshake = frame.method === 'session.open';
    try {
      const result = await dispatch(this.ctx, conn, frame.method, frame.params);
      send({ id: frame.id, result });
      // 握手刚通过：紧接着再发一次 hello，带这条连接真正的作用域与会话。客户端以它为准。
      if (handshake && conn.pending !== true) send(this.hello(conn, conn.sessionId ?? null));
    } catch (error) {
      if (error instanceof RpcError) {
        send({ id: frame.id, error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });
        return;
      }
      console.error('[marina] 处理远程请求时出错：', error);
      send({ id: frame.id, error: { code: 'internal', message: '服务端内部错误' } });
    }
  }

  /** 吊销或作用域变了：立刻断开对应的连接（FR-RMT-09）。 */
  private revoke(event: RevocationEvent): void {
    for (const peer of this.peers) {
      if (peer.conn.pending === true || peer.conn.sessionId === undefined) continue;
      if (event.type !== 'all' && event.sessionId !== peer.conn.sessionId) continue;
      const changed = event.type === 'session' && event.reason === 'scopes_changed';
      this.drop(
        peer,
        changed ? CLOSE_CODES.SCOPES_CHANGED : CLOSE_CODES.REVOKED,
        event.type === 'all' ? '所有会话已被吊销' : changed ? '会话的作用域变了，请重新连接' : '会话已被吊销',
      );
    }
  }

  private drop(peer: Peer, code: number, reason: string): void {
    // 吊销时立即注销订阅和计数。套接字的 close 事件可能晚于客户端观察到断开。
    this.forget(peer);
    peer.ws.close(code, reason);
    const handle = this.setTimer(() => peer.ws.terminate(), CLOSE_GRACE_MS);
    peer.ws.once('close', () => this.clearTimer(handle));
  }

  private forget(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    if (peer.timer !== null) this.clearTimer(peer.timer);
    peer.timer = null;
    peer.conn.dispose();
  }
}

function pathOf(req: IncomingMessage): string | null {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return null;
  }
}

function respond(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}
