import type { DeviceInfo, GuestGrantView, PairingGrantView, RedeemResultView, SessionInfo, TicketGrantView } from '@marina/contracts';
import {
  AuthError,
  type AuthErrorCode,
  type AuthScope,
  type Device,
  type DeviceRole,
  type Issuer,
  type MinTransport,
  type PairingCode,
  type ProofInput,
  type ProofVerifier,
  type RevocationEvent,
  type SecretHasher,
  type Session,
  type TicketCodec,
  type TransportFacts,
  type TransportGuard,
} from './types.ts';
import type { AuthStore } from './store.ts';
import { LOCAL_AUTH_SCOPES, dedupeScopes, isSubset, missingScopes, roleScopes } from './scopes.ts';
import { buildPairingLink } from './transport.ts';
import { deviceView, sessionView } from './views.ts';

/** 配对码有效期 10 分钟（FR-RMT-04）。 */
export const PAIRING_CODE_TTL_MS = 10 * 60_000;
/** 会话闲置 30 天须重新配对（FR-RMT-04）。 */
export const SESSION_IDLE_TTL_MS = 30 * 24 * 60 * 60_000;
/** 短时票据有效期（FR-RMT-07）。 */
export const TICKET_TTL_MS = 60_000;
/** 设备证明的有效期。 */
export const PROOF_TTL_MS = 60_000;
/**
 * 同一个远程来源在一个窗口内允许的失败次数，超过之后暂时拒绝，连配对码都不去比对。
 * 配对码有 50 位随机，穷举本来不可行；这是服务端内核在协同板第 14 节要求的又一道闸。
 */
export const ATTEMPT_LIMIT = 10;
export const ATTEMPT_WINDOW_MS = 10 * 60_000;

/**
 * 配对码字母表：32 个字符，去掉了 I、L、O、U 这些容易看错的字母。
 * 256 能被 32 整除，所以按字节取模没有偏置。
 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;
const MAX_NAME_LENGTH = 64;
const MAX_PUBLIC_KEY_LENGTH = 512;
const MIN_NONCE_LENGTH = 16;
const MAX_NONCE_LENGTH = 256;
/**
 * 失败记录表的上限。每个远程来源占一条；超过后清掉过期的记录，仍然超就整表清空。
 * 最坏情况只是暂时放开限速，不会把正常用户挡在外面。
 */
const FAILURE_TABLE_LIMIT = 10_000;

export interface AuthServiceOptions {
  store: AuthStore;
  secrets: SecretHasher;
  proofs: ProofVerifier;
  tickets: TicketCodec;
  transport: TransportGuard;
  /** 生成密码学随机字节。 */
  randomBytes(count: number): Uint8Array;
  /** 时钟，毫秒。默认取系统时间；测试里注入以便快进。 */
  now?: () => number;
  pairingCodeTtlMs?: number;
  sessionIdleTtlMs?: number;
  ticketTtlMs?: number;
  proofTtlMs?: number;
  attemptLimit?: number;
  attemptWindowMs?: number;
}

/** 配对码兑换失败的原因。函数内部据此决定要不要记一次失败。 */
type RedeemFailure = 'invalid_code' | 'code_expired' | 'code_used' | 'too_many_attempts';

export interface AuthService {
  /**
   * 生成一次性配对码。只能授予签发者自己所持作用域的子集（FR-RMT-04、05）。
   * 只能由已鉴权且持有管理作用域的连接调用；远程连接上未鉴权时不能调用。
   * 给了 baseUrl 时结果里带配对链接，配对码只放在链接的片段里。
   */
  createPairingCode(input: {
    issuer: Issuer;
    scopes?: readonly AuthScope[];
    role?: DeviceRole;
    requireApproval?: boolean;
    baseUrl?: string;
  }): PairingGrantView;
  /**
   * 兑换配对码，建立设备与会话。同步执行：同一个配对码并发兑换只会成功一次。
   * 远程连接请传入 source（远端地址或连接标识）用于防暴力尝试；本机连接可以不传。
   */
  redeemPairingCode(input: {
    code: string;
    device: { name: string; publicKey: string };
    facts: TransportFacts;
    source?: string;
  }): RedeemResultView;
  /** 待审批的设备被批准之后，用认领凭据换取正式令牌（FR-RMT-12）。 */
  claimApprovedDevice(input: { pendingToken: string; facts: TransportFacts }): RedeemResultView;
  /** 用长效令牌认出会话。令牌放在请求头或请求体里，不要放进 URL（FR-RMT-07）。 */
  authenticate(input: { token: string; facts: TransportFacts }): SessionInfo;
  /** 用长效令牌加设备证明换取短时票据。建立长连接只用票据（FR-RMT-07）。 */
  issueTicket(input: { token: string; facts: TransportFacts; proof?: ProofInput }): TicketGrantView;
  /** 兑换短时票据，得到这条长连接对应的会话。票据一次性。 */
  redeemTicket(input: { ticket: string; facts: TransportFacts }): SessionInfo;
  /**
   * 同步回答「这个会话现在还有效吗」。服务端在每次调用之前核对一次，
   * 这样即使「关闭连接」与「处理调用」赛跑，被吊销的会话也调不动任何方法。
   */
  isSessionValid(sessionId: string): boolean;
  /** 记一次活动，顺延闲置期限。 */
  touch(sessionId: string): void;
  /** 收窄会话作用域。会话自己或持有管理作用域的一方可以调用；不能放大（FR-RMT-05）。 */
  narrowSession(input: { sessionId: string; scopes: readonly AuthScope[]; by: Issuer }): SessionInfo;
  /** 调整设备的角色或作用域，不能超过配对时授予的范围（FR-RMT-19）。 */
  setDeviceScopes(input: {
    deviceId: string;
    scopes?: readonly AuthScope[];
    role?: DeviceRole;
    by: Issuer;
  }): DeviceInfo;
  approveDevice(input: { deviceId: string; by: Issuer }): DeviceInfo;
  rejectDevice(input: { deviceId: string; by: Issuer }): void;
  listDevices(): DeviceInfo[];
  listSessions(): SessionInfo[];
  revokeSession(sessionId: string): void;
  revokeDevice(deviceId: string): void;
  revokeAll(): void;
  /** 订阅吊销与作用域变更。服务端据此立刻断开对应的长连接（FR-RMT-09）。 */
  onRevocation(listener: (event: RevocationEvent) => void): () => void;
  /** 创建只读访客链接，只能看一个线程（FR-RMT-10）。 */
  createGuestLink(input: { threadId: string; by: Issuer; ttlMs?: number }): GuestGrantView;
  closeGuestLink(id: string): void;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

function generatePairingCode(randomBytes: (count: number) => Uint8Array): string {
  let code = '';
  for (const byte of randomBytes(CODE_LENGTH)) code += CODE_ALPHABET[byte % CODE_ALPHABET.length] ?? '';
  return code;
}

/** 手输容错：忽略空白与连字符，大小写不敏感，O 当作 0，I 与 L 当作 1。 */
export function normalizePairingCode(typed: string): string {
  return typed
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** 给人看的配对码，五位一组。 */
export function formatPairingCode(code: string): string {
  return code.length <= 5 ? code : `${code.slice(0, 5)}-${code.slice(5)}`;
}

const MESSAGES: Readonly<Record<AuthErrorCode, string>> = {
  invalid_params: '参数不合法',
  invalid_code: '配对码不正确',
  code_expired: '配对码已过期，请重新生成',
  code_used: '配对码已经使用过',
  invalid_token: '令牌不正确',
  session_revoked: '会话已被吊销',
  session_expired: '会话闲置太久，需要重新配对',
  device_pending: '设备等待已有设备上的用户批准',
  not_pending: '这个设备不在等待批准',
  invalid_proof: '设备证明无效',
  proof_expired: '设备证明已过期',
  proof_replayed: '设备证明已经被用过',
  invalid_ticket: '票据无效',
  ticket_expired: '票据已过期',
  ticket_replayed: '票据已经被使用过',
  transport_downgrade: '这条会话不允许在当前通道上使用',
  scope_escalation: '作用域只能收窄，不能放大',
  not_found: '记录不存在',
  forbidden: '没有做这个操作的权限',
  guest_restricted: '访客链接只能查看被分享的那个线程',
  too_many_attempts: '失败次数太多，请稍后再试',
};

export function createAuthService(options: AuthServiceOptions): AuthService {
  const { store, secrets, proofs, tickets, transport, randomBytes } = options;
  const clock = options.now ?? Date.now;
  /** 时钟读数不是有限数时，所有「是否过期」的比较都会悄悄判成没过期，所以直接报错。 */
  const now = (): number => {
    const value = clock();
    if (!Number.isFinite(value)) throw new Error('时钟返回了无效的时间');
    return value;
  };
  const pairingCodeTtlMs = options.pairingCodeTtlMs ?? PAIRING_CODE_TTL_MS;
  const sessionIdleTtlMs = options.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS;
  const ticketTtlMs = options.ticketTtlMs ?? TICKET_TTL_MS;
  const proofTtlMs = options.proofTtlMs ?? PROOF_TTL_MS;
  const attemptLimit = options.attemptLimit ?? ATTEMPT_LIMIT;
  const attemptWindowMs = options.attemptWindowMs ?? ATTEMPT_WINDOW_MS;
  const listeners = new Set<(event: RevocationEvent) => void>();
  const failures = new Map<string, { count: number; windowEndsAt: number }>();

  const newId = (): string => base64url(randomBytes(12));
  const newToken = (): string => base64url(randomBytes(32));

  function notify(event: RevocationEvent): void {
    for (const listener of listeners) listener(event);
  }

  function mustGetDevice(deviceId: string): Device {
    const device = store.getDevice(deviceId);
    if (device === null) throw new AuthError('not_found', MESSAGES.not_found);
    return device;
  }

  function mustGetSession(sessionId: string): Session {
    const session = store.getSession(sessionId);
    if (session === null) throw new AuthError('not_found', MESSAGES.not_found);
    return session;
  }

  /** 设备仍然可用：没有待审批，也没有被吊销。 */
  function assertDeviceUsable(device: Device): void {
    if (device.state === 'revoked') throw new AuthError('session_revoked', MESSAGES.session_revoked);
    if (device.state === 'pending') throw new AuthError('device_pending', MESSAGES.device_pending);
  }

  /**
   * 会话当前的问题；没有问题时返回 null。
   * 不看通道。通道是连接的属性，由调用方结合 TransportFacts 另行判断。
   */
  function sessionProblem(session: Session, at: number): AuthErrorCode | null {
    if (session.revokedAt !== null) return 'session_revoked';
    if (at >= session.idleExpiresAt) return 'session_expired';
    if (session.deviceId !== null) {
      const device = store.getDevice(session.deviceId);
      if (device === null || device.state === 'revoked') return 'session_revoked';
      if (device.state === 'pending') return 'device_pending';
    }
    return null;
  }

  /** 会话仍然有效：没有吊销、没有闲置到期、通道满足最低要求，对应的设备也仍然可用。 */
  function assertSessionUsable(session: Session, at: number, facts?: TransportFacts): void {
    const problem = sessionProblem(session, at);
    if (problem !== null) throw new AuthError(problem, MESSAGES[problem]);
    if (facts !== undefined && transport.check(session, facts) !== null) {
      throw new AuthError('transport_downgrade', MESSAGES.transport_downgrade);
    }
  }

  /** 记一次活动。设备会话顺延闲置期限；访客链接的到期时间不顺延。 */
  function touchRecord(session: Session, at: number): Session {
    const idleExpiresAt = session.kind === 'guest' ? session.idleExpiresAt : at + sessionIdleTtlMs;
    const updated: Session = { ...session, lastActiveAt: at, idleExpiresAt };
    store.putSession(updated);
    return updated;
  }

  function openDeviceSession(device: Device, at: number): { session: Session; token: string } {
    const token = newToken();
    const session: Session = {
      id: newId(),
      kind: 'device',
      deviceId: device.id,
      scopes: device.scopes,
      minTransport: device.minTransport,
      tokenHash: secrets.hashSecret(token),
      guestThreadId: null,
      createdAt: at,
      lastActiveAt: at,
      idleExpiresAt: at + sessionIdleTtlMs,
      revokedAt: null,
    };
    store.putSession(session);
    return { session, token };
  }

  /** 签发者持有的作用域。本机连接持有全部；否则必须是一个仍然有效的非访客会话。 */
  function issuerScopes(issuer: Issuer, at: number): readonly AuthScope[] {
    if (issuer.kind === 'local') return LOCAL_AUTH_SCOPES;
    const session = mustGetSession(issuer.sessionId);
    assertSessionUsable(session, at);
    if (session.kind === 'guest') throw new AuthError('forbidden', MESSAGES.forbidden);
    return session.scopes;
  }

  function requireIssuer(issuer: Issuer, need: readonly AuthScope[], at: number): void {
    const missing = missingScopes(issuerScopes(issuer, at), need);
    if (missing.length > 0) throw new AuthError('forbidden', `这个操作需要作用域：${missing.join('、')}`);
  }

  /** 校验设备证明，并保证同一个随机数在有效期内只被接受一次。只需要会话的标识。 */
  function verifyProofAndRemember(device: Device, session: Pick<Session, 'id'>, proof: ProofInput, at: number): void {
    if (proof.nonce.length < MIN_NONCE_LENGTH || proof.nonce.length > MAX_NONCE_LENGTH) {
      throw new AuthError('invalid_proof', MESSAGES.invalid_proof);
    }
    store.deleteProofNoncesBefore(session.id, at);
    const nonceHash = secrets.hashSecret(proof.nonce);
    for (const used of store.listProofNonces(session.id)) {
      if (secrets.constantTimeEqual(used.hash, nonceHash)) throw new AuthError('proof_replayed', MESSAGES.proof_replayed);
    }
    // 有效期自己再核一次，不完全依赖注入的实现。
    if (!Number.isFinite(proof.issuedAt) || Math.abs(at - proof.issuedAt) > proofTtlMs) {
      throw new AuthError('proof_expired', MESSAGES.proof_expired);
    }
    const failure = proofs.verifyProof({
      publicKey: device.publicKey,
      sessionId: session.id,
      nonce: proof.nonce,
      issuedAt: proof.issuedAt,
      signature: proof.signature,
      now: at,
    });
    if (failure !== null) {
      const expired = failure.toLowerCase().includes('expir');
      throw new AuthError(expired ? 'proof_expired' : 'invalid_proof', MESSAGES.invalid_proof);
    }
    store.putProofNonce({ sessionId: session.id, hash: nonceHash, expiresAt: at + proofTtlMs });
  }

  // ---------- 防暴力尝试配对码 ----------
  // 只对传了 source 的调用生效，也就是远程连接。本机连接不传 source，不计次数。

  function isBlocked(source: string, at: number): boolean {
    const record = failures.get(source);
    if (record === undefined) return false;
    if (record.windowEndsAt <= at) {
      failures.delete(source);
      return false;
    }
    return record.count >= attemptLimit;
  }

  function noteFailure(source: string, at: number): void {
    if (failures.size >= FAILURE_TABLE_LIMIT) {
      for (const [key, record] of failures) {
        if (record.windowEndsAt <= at) failures.delete(key);
      }
      if (failures.size >= FAILURE_TABLE_LIMIT) failures.clear();
    }
    const record = failures.get(source);
    if (record === undefined || record.windowEndsAt <= at) {
      failures.set(source, { count: 1, windowEndsAt: at + attemptWindowMs });
      return;
    }
    record.count += 1;
  }

  function revokeSession(sessionId: string): void {
    const session = store.getSession(sessionId);
    if (session === null || session.revokedAt !== null) return;
    store.putSession({ ...session, revokedAt: now() });
    notify({ type: 'session', sessionId: session.id, deviceId: session.deviceId, reason: 'revoked' });
  }

  function createPairingCode(input: {
    issuer: Issuer;
    scopes?: readonly AuthScope[];
    role?: DeviceRole;
    requireApproval?: boolean;
    baseUrl?: string;
  }): PairingGrantView {
    const at = now();
    requireIssuer(input.issuer, ['session:manage'], at);
    const role = input.role ?? 'responder';
    const requested = dedupeScopes(input.scopes ?? roleScopes(role, LOCAL_AUTH_SCOPES));
    // 配对只能授予签发者自己所持权限的子集（FR-RMT-05）。
    if (!isSubset(requested, issuerScopes(input.issuer, at))) {
      throw new AuthError('scope_escalation', MESSAGES.scope_escalation);
    }
    const code = generatePairingCode(randomBytes);
    const record: PairingCode = {
      id: newId(),
      codeHash: secrets.hashSecret(code),
      scopes: requested,
      role,
      requireApproval: input.requireApproval === true,
      createdAt: at,
      expiresAt: at + pairingCodeTtlMs,
      usedAt: null,
    };
    store.putPairingCode(record);
    return {
      id: record.id,
      code,
      // 配对码只放在链接的片段里，不会随请求发给任何服务器。
      url: input.baseUrl === undefined ? null : buildPairingLink(input.baseUrl, code),
      expiresAt: record.expiresAt,
      scopes: [...requested],
      role,
      requireApproval: record.requireApproval,
    };
  }

  /** 查配对码并判断能不能兑换。返回的问题由调用方负责转成异常并记账。 */
  function pairingProblem(input: { code: string; source?: string }, at: number): PairingCode | RedeemFailure {
    if (input.source !== undefined && isBlocked(input.source, at)) return 'too_many_attempts';
    const codeHash = secrets.hashSecret(normalizePairingCode(input.code));
    const record = store.getPairingCodeByCodeHash(codeHash);
    if (record === null || !secrets.constantTimeEqual(record.codeHash, codeHash)) return 'invalid_code';
    if (record.usedAt !== null) return 'code_used';
    if (at >= record.expiresAt) return 'code_expired';
    return record;
  }

  function redeemPairingCode(input: {
    code: string;
    device: { name: string; publicKey: string };
    facts: TransportFacts;
    source?: string;
  }): RedeemResultView {
    const at = now();
    const { publicKey } = input.device;
    if (typeof publicKey !== 'string' || publicKey.length === 0 || publicKey.length > MAX_PUBLIC_KEY_LENGTH) {
      throw new AuthError('invalid_params', MESSAGES.invalid_params);
    }
    const outcome = pairingProblem(input, at);
    if (typeof outcome === 'string') {
      // too_many_attempts 不记账：窗口结束后自然恢复。
      if (input.source !== undefined && outcome !== 'too_many_attempts') noteFailure(input.source, at);
      throw new AuthError(outcome, MESSAGES[outcome]);
    }
    const record = outcome;
    if (input.source !== undefined) failures.delete(input.source);
    // 一次性：先记下「已使用」再继续。整段同步执行，并发兑换时只有一个能走到这里。
    store.putPairingCode({ ...record, usedAt: at });

    // 经 TLS 配对得到的会话之后不得降级到非回环的明文通道（FR-SEC-07）。
    const minTransport: MinTransport = input.facts.tls ? 'tls' : 'loopback';
    const pendingToken = record.requireApproval ? newToken() : null;
    const device: Device = {
      id: newId(),
      name: input.device.name.trim().slice(0, MAX_NAME_LENGTH),
      publicKey,
      role: record.role,
      grantedScopes: record.scopes,
      scopes: record.scopes,
      state: pendingToken === null ? 'active' : 'pending',
      minTransport,
      pendingTokenHash: pendingToken === null ? null : secrets.hashSecret(pendingToken),
      createdAt: at,
      lastSeenAt: null,
      revokedAt: null,
    };
    store.putDevice(device);
    if (pendingToken !== null) {
      // 待审批：不发会话，只给一个认领凭据（FR-RMT-12）。
      return { device: deviceView(device), session: null, token: null, pendingToken };
    }
    const opened = openDeviceSession(device, at);
    return { device: deviceView(device), session: sessionView(opened.session), token: opened.token, pendingToken: null };
  }

  function claimApprovedDevice(input: { pendingToken: string; facts: TransportFacts }): RedeemResultView {
    const at = now();
    const pendingHash = secrets.hashSecret(input.pendingToken);
    let device: Device | null = null;
    for (const candidate of store.listDevices()) {
      if (candidate.pendingTokenHash !== null && secrets.constantTimeEqual(candidate.pendingTokenHash, pendingHash)) {
        device = candidate;
      }
    }
    if (device === null) throw new AuthError('invalid_token', MESSAGES.invalid_token);
    assertDeviceUsable(device);
    if (transport.check(device, input.facts) !== null) {
      throw new AuthError('transport_downgrade', MESSAGES.transport_downgrade);
    }
    // 认领凭据一次性：批准结果只发给持有设备证明密钥的那一方。
    store.putDevice({ ...device, pendingTokenHash: null, lastSeenAt: at });
    const opened = openDeviceSession(device, at);
    // 交出去的是更新之后的设备，不是还带着「待审批」的旧记录。
    return {
      device: deviceView(mustGetDevice(device.id)),
      session: sessionView(opened.session),
      token: opened.token,
      pendingToken: null,
    };
  }

  function authenticate(input: { token: string; facts: TransportFacts }): SessionInfo {
    const at = now();
    const tokenHash = secrets.hashSecret(input.token);
    const found = store.getSessionByTokenHash(tokenHash);
    // 查不到时也做一次比较，不让响应时间泄露「令牌是否存在」。
    const storedHash = found === null ? '' : found.tokenHash;
    if (found === null || !secrets.constantTimeEqual(storedHash, tokenHash)) {
      throw new AuthError('invalid_token', MESSAGES.invalid_token);
    }
    assertSessionUsable(found, at, input.facts);
    const touched = touchRecord(found, at);
    if (touched.deviceId !== null) {
      const device = store.getDevice(touched.deviceId);
      if (device !== null) store.putDevice({ ...device, lastSeenAt: at });
    }
    return sessionView(touched);
  }

  function issueTicket(input: { token: string; facts: TransportFacts; proof?: ProofInput }): TicketGrantView {
    const at = now();
    const session = authenticate({ token: input.token, facts: input.facts });
    if (session.kind === 'device') {
      const device = session.deviceId === null ? null : store.getDevice(session.deviceId);
      if (device === null) throw new AuthError('session_revoked', MESSAGES.session_revoked);
      // 长效令牌绑定到设备的证明密钥：没有证明，拿到令牌也换不到票据（FR-RMT-07）。
      if (input.proof === undefined) throw new AuthError('invalid_proof', MESSAGES.invalid_proof);
      verifyProofAndRemember(device, session, input.proof, at);
    }
    const jti = newId();
    const expiresAt = at + ticketTtlMs;
    const ticket = tickets.issue({ jti, sid: session.id, iat: at, exp: expiresAt }, ticketTtlMs);
    store.putTicket({ jti, sessionId: session.id, expiresAt, redeemedAt: null });
    return { ticket, expiresAt };
  }

  function redeemTicket(input: { ticket: string; facts: TransportFacts }): SessionInfo {
    const at = now();
    let claims: Record<string, unknown> | null;
    try {
      claims = tickets.redeem(input.ticket);
    } catch {
      claims = null;
    }
    const jti = claims === null ? undefined : claims['jti'];
    if (claims === null || typeof jti !== 'string' || jti.length === 0) {
      throw new AuthError('invalid_ticket', MESSAGES.invalid_ticket);
    }
    // 过期时间自己再核一次，不完全依赖注入的实现。
    const exp = claims['exp'];
    if (typeof exp !== 'number' || exp <= at) throw new AuthError('ticket_expired', MESSAGES.ticket_expired);

    const record = store.getTicket(jti);
    if (record === null) throw new AuthError('invalid_ticket', MESSAGES.invalid_ticket);
    if (record.redeemedAt !== null) throw new AuthError('ticket_replayed', MESSAGES.ticket_replayed);
    if (record.expiresAt <= at) throw new AuthError('ticket_expired', MESSAGES.ticket_expired);
    // 一次性：先记下，再校验会话。被吊销的会话先前换到的票据也随之作废。
    store.putTicket({ ...record, redeemedAt: at });
    const session = store.getSession(record.sessionId);
    if (session === null) throw new AuthError('invalid_ticket', MESSAGES.invalid_ticket);
    assertSessionUsable(session, at, input.facts);
    return sessionView(touchRecord(session, at));
  }

  function narrowSession(input: { sessionId: string; scopes: readonly AuthScope[]; by: Issuer }): SessionInfo {
    const at = now();
    const session = mustGetSession(input.sessionId);
    assertSessionUsable(session, at);
    const self = input.by.kind === 'session' && input.by.sessionId === session.id;
    if (!self) requireIssuer(input.by, ['session:manage'], at);
    const scopes = dedupeScopes(input.scopes);
    // 会话作用域只能收窄，不能放大（FR-RMT-05）。
    if (!isSubset(scopes, session.scopes)) throw new AuthError('scope_escalation', MESSAGES.scope_escalation);
    if (scopes.length === session.scopes.length) return sessionView(session);
    const updated: Session = { ...session, scopes };
    store.putSession(updated);
    notify({ type: 'session', sessionId: session.id, deviceId: session.deviceId, reason: 'scopes_changed' });
    return sessionView(updated);
  }

  function setDeviceScopes(input: {
    deviceId: string;
    scopes?: readonly AuthScope[];
    role?: DeviceRole;
    by: Issuer;
  }): DeviceInfo {
    const at = now();
    requireIssuer(input.by, ['session:manage'], at);
    const device = mustGetDevice(input.deviceId);
    if (device.state === 'revoked') throw new AuthError('session_revoked', MESSAGES.session_revoked);
    const role = input.role ?? device.role;
    const wanted = dedupeScopes(input.scopes ?? roleScopes(role, LOCAL_AUTH_SCOPES));
    // 不能超过配对时授予的范围；要放大只能重新配对（FR-RMT-05、19）。
    if (!isSubset(wanted, device.grantedScopes)) {
      throw new AuthError('scope_escalation', '设备的作用域不能超过配对时授予的范围，要放大请重新配对');
    }
    store.putDevice({ ...device, role, scopes: wanted });
    // 这个设备的会话立刻跟随新的范围，并断开让客户端带着新作用域重连。
    for (const session of store.listSessions()) {
      if (session.deviceId !== device.id || session.revokedAt !== null) continue;
      if (session.scopes.length === wanted.length && isSubset(session.scopes, wanted)) continue;
      store.putSession({ ...session, scopes: wanted });
      notify({ type: 'session', sessionId: session.id, deviceId: device.id, reason: 'scopes_changed' });
    }
    return deviceView(mustGetDevice(device.id));
  }

  function approveDevice(input: { deviceId: string; by: Issuer }): DeviceInfo {
    const at = now();
    requireIssuer(input.by, ['session:manage'], at);
    const device = mustGetDevice(input.deviceId);
    if (device.state !== 'pending') throw new AuthError('not_pending', MESSAGES.not_pending);
    const updated: Device = { ...device, state: 'active' };
    store.putDevice(updated);
    return deviceView(updated);
  }

  function rejectDevice(input: { deviceId: string; by: Issuer }): void {
    const at = now();
    requireIssuer(input.by, ['session:manage'], at);
    const device = mustGetDevice(input.deviceId);
    if (device.state !== 'pending') throw new AuthError('not_pending', MESSAGES.not_pending);
    store.putDevice({ ...device, state: 'revoked', revokedAt: at, pendingTokenHash: null });
  }

  function revokeDevice(deviceId: string): void {
    const device = store.getDevice(deviceId);
    if (device === null) return;
    const at = now();
    if (device.state !== 'revoked') {
      store.putDevice({ ...device, state: 'revoked', revokedAt: at, pendingTokenHash: null });
    }
    for (const session of store.listSessions()) {
      if (session.deviceId === deviceId) revokeSession(session.id);
    }
  }

  function revokeAll(): void {
    const at = now();
    for (const code of store.listPairingCodes()) {
      if (code.usedAt === null) store.putPairingCode({ ...code, usedAt: at });
    }
    for (const device of store.listDevices()) {
      if (device.state !== 'revoked') {
        store.putDevice({ ...device, state: 'revoked', revokedAt: at, pendingTokenHash: null });
      }
    }
    for (const session of store.listSessions()) {
      if (session.revokedAt === null) store.putSession({ ...session, revokedAt: at });
    }
    notify({ type: 'all', reason: 'revoked' });
  }

  function createGuestLink(input: { threadId: string; by: Issuer; ttlMs?: number }): GuestGrantView {
    const at = now();
    requireIssuer(input.by, ['guest:create'], at);
    if (input.threadId.length === 0) throw new AuthError('invalid_params', MESSAGES.invalid_params);
    const token = newToken();
    const expiresAt = at + (input.ttlMs ?? sessionIdleTtlMs);
    // 访客链接只有只读作用域、只对一个线程有效，不需要对方注册（FR-RMT-10）。
    const session: Session = {
      id: newId(),
      kind: 'guest',
      deviceId: null,
      scopes: ['thread:read'],
      minTransport: 'loopback',
      tokenHash: secrets.hashSecret(token),
      guestThreadId: input.threadId,
      createdAt: at,
      lastActiveAt: at,
      idleExpiresAt: expiresAt,
      revokedAt: null,
    };
    store.putSession(session);
    return { id: session.id, token, expiresAt, threadId: input.threadId };
  }

  function closeGuestLink(id: string): void {
    const session = store.getSession(id);
    if (session === null || session.kind !== 'guest') throw new AuthError('not_found', MESSAGES.not_found);
    revokeSession(id);
  }

  return {
    createPairingCode,
    redeemPairingCode,
    claimApprovedDevice,
    authenticate,
    issueTicket,
    redeemTicket,
    isSessionValid: (sessionId) => {
      const session = store.getSession(sessionId);
      return session !== null && sessionProblem(session, now()) === null;
    },
    touch: (sessionId) => {
      const at = now();
      const session = mustGetSession(sessionId);
      assertSessionUsable(session, at);
      touchRecord(session, at);
    },
    narrowSession,
    setDeviceScopes,
    approveDevice,
    rejectDevice,
    // 交出去的都是契约的线上视图，不含任何哈希。
    listDevices: () => store.listDevices().map(deviceView),
    listSessions: () => store.listSessions().map(sessionView),
    revokeSession,
    revokeDevice,
    revokeAll,
    onRevocation: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    createGuestLink,
    closeGuestLink,
  };
}
