/**
 * 测试用的假远程网关：按契约 v1 与服务端的远程网关那样握手，鉴权用**真的** @marina/remote-auth。
 *
 * 所以在这上面跑通的配对、设备证明、换票据，算法与服务端一致，不是自己编一套。它与服务端相比少的是：
 * 作用域逐方法校验、握手限时、限速这些网关自己的规矩（那些归服务端的测试）。
 *
 * 只在测试里用（依赖 devDependencies 里的 ws），不从 index.ts 导出。
 */
import { WebSocketServer, type WebSocket } from 'ws';
import { AuthError, createMemoryStore, createNodeAuthService, generateTicketKey, type AuthService, type TransportFacts } from '@marina/remote-auth';
import type { DeviceInfo, RpcResponse, Scope, ServerHello } from '@marina/contracts';

export interface FakeGatewayOptions {
  environmentId?: string;
  name?: string;
  /** 换掉它来模拟版本不一致。 */
  protocol?: number;
  now?: () => number;
  /** 假装套接字的事实。默认按远程连接算：不是回环、没有 TLS。 */
  facts?: TransportFacts;
  /** 生成的配对码要不要审批（FR-RMT-12）。 */
  requireApproval?: boolean;
  /** 接受了票据却不发第二次 hello。 */
  skipSecondHello?: boolean;
  /** 让 env.describe 回别的东西（模拟对方不符合约定，或者换了一个环境）。 */
  describeOverride?: unknown;
}

export interface RequestRecord {
  method: string;
  params: unknown;
}

export interface FakeGateway {
  url: string;
  auth: AuthService;
  /** 生成的每个配对码。 */
  createCode(): { code: string };
  approvePending(): number;
  /** 这台网关收到过的请求，按先后。用来断言凭据有没有发出去。 */
  requests: RequestRecord[];
  helloCount(): number;
  /** 不再接受新连接（模拟对方关机）。已经连着的不动。 */
  setOffline(offline: boolean): void;
  /** 按 CLOSE_CODES 断开当前所有连接（模拟吊销）。 */
  disconnect(code: number, reason: string): void;
  close(): Promise<void>;
}

const BOOTSTRAP = new Set(['env.describe', 'env.pair.redeem', 'env.pair.claim', 'session.ticket', 'session.open']);

/** 与服务端 apps/server/src/remote/policy.ts 的 rpcCodeOfAuthError 相同的换法。 */
function codeOf(error: AuthError): string {
  switch (error.code) {
    case 'forbidden':
      return 'permission_denied';
    case 'guest_restricted':
    case 'session_revoked':
    case 'session_expired':
    case 'invalid_token':
      return 'unauthorized';
    default:
      return error.code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('参数不对');
  return value;
};

export function startFakeGateway(options: FakeGatewayOptions = {}): Promise<FakeGateway> {
  const now = options.now ?? Date.now;
  const facts = options.facts ?? { loopback: false, tls: false };
  const environmentId = options.environmentId ?? 'env-fake';
  const name = options.name ?? '假的环境';
  const protocol = options.protocol ?? 1;
  const auth = createNodeAuthService({ store: createMemoryStore(), ticketKey: generateTicketKey(), now });
  const requests: RequestRecord[] = [];
  const sockets = new Set<WebSocket>();
  let hellos = 0;
  let offline = false;
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });

  const hello = (patch: Partial<ServerHello>): ServerHello => ({
    protocol,
    version: '0.0.1',
    environmentId,
    name,
    scopes: [],
    sessionId: null,
    implemented: [
      'env.describe',
      'env.pair.redeem',
      'env.pair.claim',
      'session.ticket',
      'session.open',
      'thread.list',
      'inbox.list',
      'env.status',
    ],
    ...patch,
  });

  const handle = (method: string, params: unknown): unknown => {
    const input = isRecord(params) ? params : {};
    switch (method) {
      case 'env.describe':
        if (options.describeOverride !== undefined) return options.describeOverride;
        return { environmentId, name, version: '0.0.1', protocol, now: now() };
      case 'env.pair.redeem': {
        const device = input['device'];
        if (!isRecord(device)) throw new Error('参数不对');
        return auth.redeemPairingCode({
          code: text(input['code']),
          device: { name: text(device['name']), publicKey: text(device['publicKey']) },
          facts,
          source: 'fake',
        });
      }
      case 'env.pair.claim':
        return auth.claimApprovedDevice({ pendingToken: text(input['pendingToken']), facts });
      case 'session.ticket': {
        const proof = input['proof'];
        if (!isRecord(proof)) throw new Error('参数不对');
        return auth.issueTicket({
          token: text(input['token']),
          facts,
          proof: {
            nonce: text(proof['nonce']),
            issuedAt: Number(proof['issuedAt']),
            signature: text(proof['signature']),
          },
        });
      }
      case 'session.open':
        return { session: auth.redeemTicket({ ticket: text(input['ticket']), facts }) };
      default:
        return null;
    }
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.on('connection', (socket) => {
      if (offline) {
        socket.close(1001, 'going away');
        return;
      }
      // 已鉴权的标记：session.open 通过之后才有。
      let session: { id: string; scopes: Scope[] } | null = null;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      hellos += 1;
      socket.send(JSON.stringify({ method: 'hello', params: hello({}) }));
      socket.on('message', (data) => {
        let frame: unknown;
        try {
          frame = JSON.parse(String(data));
        } catch {
          return;
        }
        if (!isRecord(frame) || typeof frame['id'] !== 'number' || typeof frame['method'] !== 'string') return;
        const id = frame['id'];
        const method = frame['method'];
        const params = frame['params'];
        requests.push({ method, params });
        // 握手通过之前只放行白名单；别的方法回 unauthorized 并断开，与服务端一致。
        if (session === null && !BOOTSTRAP.has(method)) {
          const response: RpcResponse = { id, error: { code: 'unauthorized', message: '还没有完成握手' } };
          socket.send(JSON.stringify(response));
          socket.close(4001, '还没有完成握手');
          return;
        }
        let result: unknown;
        try {
          result = handle(method, params);
        } catch (error) {
          const response: RpcResponse = {
            id,
            error: {
              code: error instanceof AuthError ? codeOf(error) : 'internal',
              message: error instanceof Error ? error.message : String(error),
            },
          };
          socket.send(JSON.stringify(response));
          return;
        }
        // 握手的最后一步：先回响应，紧接着再发一次 hello。响应与 hello 的先后不作保证，客户端两种都要接得住。
        const opened = method === 'session.open' ? (result as { session: { id: string; scopes: Scope[] } }).session : null;
        const response: RpcResponse = { id, result };
        if (opened !== null) {
          socket.send(JSON.stringify(response));
          if (options.skipSecondHello !== true) {
            session = opened;
            const upgraded = hello({ sessionId: opened.id, scopes: opened.scopes });
            hellos += 1;
            socket.send(JSON.stringify({ method: 'hello', params: upgraded }));
          }
          return;
        }
        socket.send(JSON.stringify(response));
      });
    });
    // 绑定是异步的：等 listening 之后才拿得到端口。
    server.once('listening', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      reject(new Error('没有拿到端口'));
      return;
    }
    resolve({
      url: `ws://127.0.0.1:${address.port}/rpc`,
      auth,
      createCode: () => auth.createPairingCode({ issuer: { kind: 'local' }, requireApproval: options.requireApproval === true }),
      approvePending(): number {
        let count = 0;
        for (const device of auth.listDevices() as DeviceInfo[]) {
          if (device.state === 'pending') {
            auth.approveDevice({ deviceId: device.id, by: { kind: 'local' } });
            count += 1;
          }
        }
        return count;
      },
      requests,
      helloCount: () => hellos,
      setOffline(value) {
        offline = value;
      },
      disconnect(code, reason) {
        for (const socket of sockets) socket.close(code, reason);
      },
      close: () =>
        new Promise<void>((done) => {
          for (const socket of sockets) socket.terminate();
          server.close(() => done());
        }),
    });
    });
  });
}

/** 让真实的时间过去一会儿：WebSocket 的收发与定时器不走假时钟。 */
export const realWait = (ms = 15): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 一直等到条件成立，最多等 limit 毫秒；超时返回 false。 */
export async function until(condition: () => boolean | Promise<boolean>, limit = 2_000): Promise<boolean> {
  const deadline = Date.now() + limit;
  while (!(await condition())) {
    if (Date.now() >= deadline) return false;
    await realWait(5);
  }
  return true;
}
