/**
 * 配对的客户端这一半（FR-RMT-04、07、12、18）。
 *
 * 兑换配对码：
 *   连上 → 第一次 hello → env.describe 并核对 → env.pair.redeem { code, device: { name, publicKey } }
 * 对方回长效令牌与会话。凭据按环境存，不按地址存：之后不管从哪条路由连过来，用的都是这一份（FR-RMT-18）。
 *
 * 设备先生成一对 Ed25519 证明密钥，公钥交出去、私钥留下。长效令牌绑定这把私钥：换票据时要它签名（FR-RMT-07）。
 *
 * 要审批时（FR-RMT-12）对方只回一张认领凭据：已有设备上的用户批准之后，再拿它换正式令牌（claimDevice）。
 * 认领凭据和令牌一样是秘密，存在凭据库里，不进环境簿。
 *
 * 配对码只放在请求体里；在这里的任何返回值、错误信息里都不出现。
 */
import { randomBytes } from 'node:crypto';
import type { DeviceInfo, RpcMethodName, SessionInfo } from '@marina/contracts';
import { PortError, type RpcClient } from '@marina/client-runtime';
import { createProof, generateDeviceKeyPair, normalizePairingCode, pairingCodeFromLink } from '@marina/remote-auth';
import { toConnectError } from './errors.ts';
import { openPreAuth, type PreAuthOptions, type PreAuthSession } from './preauth.ts';
import type { PendingPairing, RemoteCredential } from './types.ts';
import { ConnectError } from './types.ts';
import { codeOfProblem, type Verification, type VerifyOptions } from './verify.ts';

export const REDEEM_METHOD = 'env.pair.redeem' as const satisfies RpcMethodName;
export const CLAIM_METHOD = 'env.pair.claim' as const satisfies RpcMethodName;
export const TICKET_METHOD = 'session.ticket' as const satisfies RpcMethodName;

/** 这台设备自报的名字的上限（与服务端一致）。 */
const MAX_DEVICE_NAME = 64;

export interface PairOptions extends PreAuthOptions, VerifyOptions {
  /** 路由地址（ws:// 或 wss://）。 */
  url: string;
  /** 这台设备叫什么，给人看的。省略时用「Ruddan 命令行」。 */
  deviceName?: string;
  /** 配对码，或者整个配对链接（链接里的配对码只在片段里）。 */
  code: string;
}

/**
 * 配对的结果。environmentName 是对方自报的名字（hello 里的），不可信，只用来给人在环境簿里显示。
 */
export type PairOutcome =
  | { status: 'paired'; environmentName: string; credential: RemoteCredential; device: DeviceInfo; session: SessionInfo }
  /** 等已有设备上的用户批准（FR-RMT-12）。 */
  | { status: 'pending'; environmentName: string; pending: PendingPairing; device: DeviceInfo };

export type ClaimOutcome =
  | { status: 'paired'; environmentName: string; credential: RemoteCredential; device: DeviceInfo; session: SessionInfo }
  /** 还没批准，过一会儿再问。 */
  | { status: 'waiting' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 配对码：人可能敲进小写、空格、横线，或者直接贴整个链接。 */
export function pairingCodeOf(input: string): string {
  const trimmed = input.trim();
  const fromLink = /[#/]/.test(trimmed) ? pairingCodeFromLink(trimmed) : null;
  const code = normalizePairingCode(fromLink ?? trimmed);
  if (code.length < 4) throw new ConnectError('pairing_rejected', '配对码太短：请输入对方界面或 marina pair create 显示的配对码，或者整个配对链接', true);
  return code;
}

function recordView(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ConnectError('bad_descriptor', `${what} 的返回不符合约定`, true);
  return value;
}

/** 兑换与认领共用的收尾：把对方的回答整理成凭据。 */
function outcomeOf(
  raw: unknown,
  context: {
    environmentId: string;
    environmentName: string;
    keys: { publicKey: string; privateKey: string };
    deviceName: string;
    now: () => number;
  },
): PairOutcome {
  const result = recordView(raw, '兑换配对码');
  const device = recordView(result['device'], '兑换配对码（device）');
  if (typeof device['id'] !== 'string' || device['id'] === '') throw new ConnectError('bad_descriptor', '兑换配对码的返回里没有设备标识', true);
  const deviceInfo = device as unknown as DeviceInfo;
  const pendingToken = result['pendingToken'];
  if (typeof pendingToken === 'string' && pendingToken !== '') {
    return {
      status: 'pending',
      environmentName: context.environmentName,
      pending: {
        environmentId: context.environmentId,
        pendingToken,
        publicKey: context.keys.publicKey,
        privateKey: context.keys.privateKey,
        deviceName: context.deviceName,
        createdAt: context.now(),
      },
      device: deviceInfo,
    };
  }
  const token = result['token'];
  const session = isRecord(result['session']) ? result['session'] : null;
  if (typeof token !== 'string' || token === '' || session === null || typeof session['id'] !== 'string') {
    throw new ConnectError('bad_descriptor', '兑换配对码的返回里既没有令牌也没有认领凭据', true);
  }
  // 通道的最低要求以服务端的判断为准：它看的是套接字本身的事实。
  const minTransport = device['minTransport'] === 'tls' ? 'tls' : 'loopback';
  return {
    status: 'paired',
    environmentName: context.environmentName,
    credential: {
      environmentId: context.environmentId,
      token,
      publicKey: context.keys.publicKey,
      privateKey: context.keys.privateKey,
      sessionId: session['id'],
      minTransport,
      deviceId: device['id'],
      deviceName: context.deviceName,
      createdAt: context.now(),
    },
    device: deviceInfo,
    session: session as unknown as SessionInfo,
  };
}

/** 这一段连接里先核对环境，再发配对码或认领凭据。核对不过就停，什么都不发。 */
async function verified(session: PreAuthSession, options: VerifyOptions): Promise<{ environmentId: string }> {
  const verification: Verification = await session.describe(options);
  if (!verification.ok) {
    throw new ConnectError(codeOfProblem(verification.problem), `${verification.message}。${verification.fix}`, true);
  }
  return { environmentId: verification.descriptor.environmentId };
}

const call = (rpc: RpcClient, method: string, params: unknown): Promise<unknown> =>
  rpc.request(method, params, 'read').catch((error: unknown) => {
    throw toConnectError(error, 'unreachable', `${method} 没有得到回答`);
  });

/** 兑换配对码，建立设备与会话。 */
export async function pairDevice(options: PairOptions): Promise<PairOutcome> {
  const code = pairingCodeOf(options.code);
  const deviceName = (options.deviceName?.trim() || 'Ruddan 命令行').slice(0, MAX_DEVICE_NAME);
  const now = options.now ?? Date.now;
  // 设备证明密钥在发出任何东西之前就生成好：公钥随兑换请求交出去，私钥不离开这台设备。
  const keys = generateDeviceKeyPair();
  const session = await openPreAuth(options.url, preAuthOf(options));
  try {
    const { environmentId } = await verified(session, options);
    const raw = await call(session.rpc, REDEEM_METHOD, { code, device: { name: deviceName, publicKey: keys.publicKey } });
    return outcomeOf(raw, { environmentId, environmentName: session.hello.name, keys, deviceName, now });
  } finally {
    session.close();
  }
}

/** 待审批的设备被批准之后，用认领凭据换正式令牌。还没批准时回 waiting。 */
export async function claimDevice(
  pending: PendingPairing,
  options: PreAuthOptions & VerifyOptions & { url: string; deviceName?: string },
): Promise<ClaimOutcome> {
  const now = options.now ?? Date.now;
  const session = await openPreAuth(options.url, preAuthOf(options));
  try {
    const { environmentId } = await verified(session, { ...options, expectedEnvironmentId: pending.environmentId });
    let raw: unknown;
    try {
      raw = await session.rpc.request(CLAIM_METHOD, { pendingToken: pending.pendingToken }, 'read');
    } catch (error) {
      if (error instanceof PortError && error.code === 'remote' && error.remoteCode === 'device_pending') return { status: 'waiting' };
      // 认领凭据不对或已用过：服务端回 unauthorized。这说的是这张认领凭据，不是设备会话，所以要重新配对，不是「会话被拒」。
      if (error instanceof PortError && error.code === 'remote' && error.remoteCode === 'unauthorized') {
        throw new ConnectError('pairing_rejected', `${error.message}；认领凭据不对、已经用过，或者这次配对已被拒绝，请重新配对`, true);
      }
      throw toConnectError(error, 'unreachable', `${CLAIM_METHOD} 没有得到回答`);
    }
    const outcome = outcomeOf(raw, {
      environmentId,
      environmentName: session.hello.name,
      keys: { publicKey: pending.publicKey, privateKey: pending.privateKey },
      // 设备名以兑换时自报的为准。
      deviceName: pending.deviceName || options.deviceName || '',
      now,
    });
    if (outcome.status !== 'paired') throw new ConnectError('pairing_rejected', '对方又回了一张认领凭据，而不是令牌；请重新配对', true);
    return {
      status: 'paired',
      environmentName: outcome.environmentName,
      credential: outcome.credential,
      device: outcome.device,
      session: outcome.session,
    };
  } finally {
    session.close();
  }
}

function preAuthOf(options: PreAuthOptions): PreAuthOptions {
  const { openTimeoutMs, timeoutMs, createTransport, setTimer, clearTimer } = options;
  return { openTimeoutMs, timeoutMs, createTransport, setTimer, clearTimer };
}

/**
 * 用长效令牌换一张短时票据（60 秒、一次性）。设备会话要带设备证明：对「会话标识、随机数、签发时间」签名。
 * 签发时间按对方的时间写（skewMs 是对方时间减本机时间），所以本机时钟不准也不至于被拒。
 * 调用之前必须已经核对过对方是预期的环境：令牌在这个请求里发出去。
 */
export async function requestTicket(
  rpc: RpcClient,
  credential: RemoteCredential,
  options: { skewMs?: number; now?: () => number } = {},
): Promise<{ ticket: string; expiresAt: number }> {
  const now = options.now ?? Date.now;
  const skewMs = options.skewMs ?? 0;
  const nonce = randomBytes(24).toString('base64url');
  const issuedAt = Math.round(now() + skewMs);
  const signature = createProof(credential.privateKey, { sessionId: credential.sessionId, nonce, issuedAt });
  const raw: unknown = await rpc
    .request(TICKET_METHOD, { token: credential.token, proof: { nonce, issuedAt, signature } }, 'read')
    .catch((error: unknown) => {
      throw toConnectError(error, 'unreachable', '换票据没有得到回答');
    });
  const result = recordView(raw, '换票据');
  if (typeof result['ticket'] !== 'string' || result['ticket'] === '' || typeof result['expiresAt'] !== 'number') {
    throw new ConnectError('bad_descriptor', '换票据的返回不符合约定', true);
  }
  return { ticket: result['ticket'], expiresAt: result['expiresAt'] };
}

/** 握手之前要调的方法。测试里核对它们都在契约的方法表里、鉴权级别是 bootstrap。 */
export const PRE_AUTH_METHODS = [REDEEM_METHOD, CLAIM_METHOD, TICKET_METHOD] as const;
