import type { Device, PairingCode, ProofNonce, Session, TicketRecord } from './types.ts';

/**
 * 鉴权数据的存储。
 * 持久化由服务端提供（它有自己的 SQLite 迁移机制），这里只定接口，另给一个内存实现供测试。
 * 约定：所有写都是整条覆盖；list 类方法返回快照，调用方可以在遍历时写。
 */
export interface AuthStore {
  getDevice(deviceId: string): Device | null;
  listDevices(): Device[];
  putDevice(device: Device): void;

  getSession(sessionId: string): Session | null;
  /** 按长效令牌的哈希查会话。 */
  getSessionByTokenHash(tokenHash: string): Session | null;
  listSessions(): Session[];
  putSession(session: Session): void;

  getPairingCode(id: string): PairingCode | null;
  /** 按配对码的哈希查配对码。 */
  getPairingCodeByCodeHash(codeHash: string): PairingCode | null;
  listPairingCodes(): PairingCode[];
  putPairingCode(code: PairingCode): void;

  getTicket(jti: string): TicketRecord | null;
  putTicket(ticket: TicketRecord): void;

  listProofNonces(sessionId: string): ProofNonce[];
  putProofNonce(nonce: ProofNonce): void;
  deleteProofNoncesBefore(sessionId: string, time: number): void;
}

/** 内存实现。数据随进程消失，只用于测试与演示。 */
export function createMemoryStore(): AuthStore {
  const devices = new Map<string, Device>();
  const sessions = new Map<string, Session>();
  const pairingCodes = new Map<string, PairingCode>();
  const tickets = new Map<string, TicketRecord>();
  const proofNonces = new Map<string, ProofNonce[]>();
  const tokenIndex = new Map<string, string>();
  const codeIndex = new Map<string, string>();

  return {
    getDevice: (deviceId) => devices.get(deviceId) ?? null,
    listDevices: () => [...devices.values()],
    putDevice: (device) => {
      devices.set(device.id, device);
    },

    getSession: (sessionId) => sessions.get(sessionId) ?? null,
    getSessionByTokenHash: (tokenHash) => {
      const sessionId = tokenIndex.get(tokenHash);
      return sessionId === undefined ? null : (sessions.get(sessionId) ?? null);
    },
    listSessions: () => [...sessions.values()],
    putSession: (session) => {
      sessions.set(session.id, session);
      tokenIndex.set(session.tokenHash, session.id);
    },

    getPairingCode: (id) => pairingCodes.get(id) ?? null,
    getPairingCodeByCodeHash: (codeHash) => {
      const id = codeIndex.get(codeHash);
      return id === undefined ? null : (pairingCodes.get(id) ?? null);
    },
    listPairingCodes: () => [...pairingCodes.values()],
    putPairingCode: (code) => {
      pairingCodes.set(code.id, code);
      codeIndex.set(code.codeHash, code.id);
    },

    getTicket: (jti) => tickets.get(jti) ?? null,
    putTicket: (ticket) => {
      tickets.set(ticket.jti, ticket);
    },

    listProofNonces: (sessionId) => [...(proofNonces.get(sessionId) ?? [])],
    putProofNonce: (nonce) => {
      const list = proofNonces.get(nonce.sessionId) ?? [];
      list.push(nonce);
      proofNonces.set(nonce.sessionId, list);
    },
    deleteProofNoncesBefore: (sessionId, time) => {
      const kept = (proofNonces.get(sessionId) ?? []).filter((nonce) => nonce.expiresAt > time);
      if (kept.length === 0) proofNonces.delete(sessionId);
      else proofNonces.set(sessionId, kept);
    },
  };
}
