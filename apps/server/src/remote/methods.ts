/**
 * 配对、会话与访客链接的方法（FR-RMT-04 到 07、09、10、12、19）。
 *
 * 逻辑都在 @marina/remote-auth 里，它交回来的就是契约的线上视图，这里原样当结果发出去。
 * 这个文件只做三件事：校验参数；把这条连接的事实（是本机连接还是某个会话、经哪种通道、从哪来）交给它；
 * 把它的 AuthError 留给 dispatch 换成 RPC 错误。谁能调这些方法由 dispatch 按 METHOD_META 逐个核对作用域。
 */
import { randomUUID } from 'node:crypto';
import { RpcError, SCOPES, type Accepted, type DeviceRole, type RpcResult, type Scope } from '@marina/contracts';
import type { Issuer, ProofInput, TransportFacts } from '@marina/remote-auth';
import { invalid, optionalInt, recordOf, textOf } from '../params.ts';
import type { AppContext, Connection } from '../rpc.ts';

const accepted = (): Accepted => ({ accepted: true, commandId: randomUUID(), warning: null });

/** 操作的发起者：本机连接，或这条远程连接握手时用的那个会话（它会校验发起者自己持有没有相应作用域）。 */
export const issuerOf = (conn: Connection): Issuer =>
  conn.sessionId === undefined ? { kind: 'local' } : { kind: 'session', sessionId: conn.sessionId };

/** 连接所经通道的事实。本机连接恒为回环。 */
export const factsOf = (conn: Connection): TransportFacts => conn.transport?.facts ?? { loopback: true, tls: false };

/** 连接的来源地址，防暴力尝试按它计数。本机连接不计数。 */
const sourceOf = (conn: Connection): string | undefined => conn.transport?.source;

const roleOf = (value: unknown): DeviceRole => {
  if (value === 'viewer' || value === 'responder' || value === 'controller') return value;
  invalid('role 只能是 viewer、responder 或 controller');
};

const scopesOf = (value: unknown): Scope[] => {
  if (!Array.isArray(value) || value.length > SCOPES.length) invalid('scopes 必须是数组');
  const out: Scope[] = [];
  for (const scope of value) {
    if (typeof scope !== 'string' || !(SCOPES as readonly string[]).includes(scope)) invalid(`未知的作用域：${String(scope)}`);
    if (!out.includes(scope as Scope)) out.push(scope as Scope);
  }
  return out;
};

const proofOf = (value: unknown): ProofInput => {
  const proof = recordOf(value);
  const issuedAt = proof.issuedAt;
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) invalid('proof.issuedAt 必须是一个数');
  return { nonce: textOf(proof, 'nonce', 256), issuedAt, signature: textOf(proof, 'signature', 1024) };
};

/** 这里接进去的方法。参数在函数体里逐个校验，所以入参按 unknown 收；返回值与契约逐方法对上。 */
export type AuthMethod =
  | 'env.pair.create'
  | 'env.pair.redeem'
  | 'env.pair.claim'
  | 'session.ticket'
  | 'session.open'
  | 'session.list'
  | 'session.revoke'
  | 'session.revokeDevice'
  | 'session.revokeAll'
  | 'session.updateDevice'
  | 'session.approveDevice'
  | 'session.rejectDevice'
  | 'session.narrow'
  | 'guest.create'
  | 'guest.close';

type AuthHandlers = {
  [M in AuthMethod]: (ctx: AppContext, conn: Connection, params: unknown) => RpcResult<M> | Promise<RpcResult<M>>;
};

export const authHandlers: AuthHandlers = {
  /** 生成一次性配对码（FR-RMT-04）。只能授予发起者自己所持作用域的子集。 */
  'env.pair.create': (ctx, conn, params) => {
    const input = recordOf(params);
    const role = input.role === undefined ? undefined : roleOf(input.role);
    if (input.requireApproval !== undefined && typeof input.requireApproval !== 'boolean') invalid('requireApproval 必须是布尔值');
    return ctx.auth.createPairingCode({
      issuer: issuerOf(conn),
      ...(input.scopes === undefined ? {} : { scopes: scopesOf(input.scopes) }),
      ...(role === undefined ? {} : { role }),
      ...(input.requireApproval === undefined ? {} : { requireApproval: input.requireApproval as boolean }),
      ...(input.baseUrl === undefined ? {} : { baseUrl: textOf(input, 'baseUrl', 2048) }),
    });
  },

  /** 兑换配对码，建立设备与会话。来源一定带上，否则不记失败次数。 */
  'env.pair.redeem': (ctx, conn, params) => {
    const input = recordOf(params);
    const device = recordOf(input.device);
    return ctx.auth.redeemPairingCode({
      code: textOf(input, 'code', 128),
      device: { name: textOf(device, 'name', 64), publicKey: textOf(device, 'publicKey', 512) },
      facts: factsOf(conn),
      source: sourceOf(conn),
    });
  },

  /** 待审批的设备被批准之后，用认领凭据换取正式令牌（FR-RMT-12）。 */
  'env.pair.claim': (ctx, conn, params) =>
    ctx.auth.claimApprovedDevice({ pendingToken: textOf(recordOf(params), 'pendingToken', 512), facts: factsOf(conn) }),

  /** 用长效令牌加设备证明换取短时票据（FR-RMT-07）。令牌在请求帧里，不进 URL。 */
  'session.ticket': (ctx, conn, params) => {
    const input = recordOf(params);
    const proof = input.proof === undefined ? undefined : proofOf(input.proof);
    return ctx.auth.issueTicket({
      token: textOf(input, 'token', 512),
      facts: factsOf(conn),
      ...(proof === undefined ? {} : { proof }),
    });
  },

  /**
   * 握手的最后一步：交出一次性票据，换回这条连接对应的会话（FR-RMT-07）。
   * 成功之后这条连接按该会话鉴权；远程网关会紧接着再发一次 hello。本机连接本来就不需要握手。
   */
  'session.open': (ctx, conn, params) => {
    if (conn.pending !== true || conn.transport === undefined || conn.adopt === undefined) {
      throw new RpcError('unsupported', '这条连接不需要握手');
    }
    const session = ctx.auth.redeemTicket({ ticket: textOf(recordOf(params), 'ticket', 512), facts: conn.transport.facts });
    conn.adopt(session);
    return { session };
  },

  /** 已配对的设备与它们的会话（FR-RMT-09）。 */
  'session.list': (ctx) => ({ devices: ctx.auth.listDevices(), sessions: ctx.auth.listSessions() }),

  'session.revoke': (ctx, _conn, params) => {
    ctx.auth.revokeSession(textOf(recordOf(params), 'sessionId'));
    return accepted();
  },
  'session.revokeDevice': (ctx, _conn, params) => {
    ctx.auth.revokeDevice(textOf(recordOf(params), 'deviceId'));
    return accepted();
  },
  'session.revokeAll': (ctx) => {
    ctx.auth.revokeAll();
    return accepted();
  },

  /** 调整设备的角色或作用域；只能在配对时授予的范围内（FR-RMT-19）。 */
  'session.updateDevice': (ctx, conn, params) => {
    const input = recordOf(params);
    const role = input.role === undefined ? undefined : roleOf(input.role);
    return {
      device: ctx.auth.setDeviceScopes({
        deviceId: textOf(input, 'deviceId'),
        ...(input.scopes === undefined ? {} : { scopes: scopesOf(input.scopes) }),
        ...(role === undefined ? {} : { role }),
        by: issuerOf(conn),
      }),
    };
  },
  'session.approveDevice': (ctx, conn, params) => ({
    device: ctx.auth.approveDevice({ deviceId: textOf(recordOf(params), 'deviceId'), by: issuerOf(conn) }),
  }),
  'session.rejectDevice': (ctx, conn, params) => {
    ctx.auth.rejectDevice({ deviceId: textOf(recordOf(params), 'deviceId'), by: issuerOf(conn) });
    return accepted();
  },

  /** 会话收窄自己的作用域，只能收窄不能放大（FR-RMT-05）。 */
  'session.narrow': (ctx, conn, params) => {
    const input = recordOf(params);
    return {
      session: ctx.auth.narrowSession({ sessionId: textOf(input, 'sessionId'), scopes: scopesOf(input.scopes), by: issuerOf(conn) }),
    };
  },

  /** 只读访客链接，只能看一个线程（FR-RMT-10）。令牌只在这一次响应里出现。 */
  'guest.create': (ctx, conn, params) => {
    const input = recordOf(params);
    const threadId = textOf(input, 'threadId');
    if (ctx.orchestrator.getThread(threadId) === null) throw new RpcError('not_found', '线程不存在');
    const ttlMs = optionalInt(input, 'ttlMs', 60_000, 30 * 24 * 60 * 60_000);
    return ctx.auth.createGuestLink({ threadId, by: issuerOf(conn), ...(ttlMs === undefined ? {} : { ttlMs }) });
  },
  'guest.close': (ctx, _conn, params) => {
    ctx.auth.closeGuestLink(textOf(recordOf(params), 'id'));
    return accepted();
  },
};
