/**
 * 鉴权数据的持久化（FR-RMT-04、05、07）：给 @marina/remote-auth 的 SQLite 存储。
 *
 * 那个包只定接口、不管落在哪；这里用内核自己的库。每张表一条记录一行，整条记录以 JSON 存放，
 * 因为“所有写都是整条覆盖”。只建表、不改核心的迁移：表名一律带 auth_ 前缀，不与别的模块相撞。
 * 记录里有令牌、配对码、认领凭据的**哈希**和设备公钥，没有明文；明文只在签发或兑换的响应里出现一次（FR-SEC-03）。
 */
import type { AuthStore, Device, Session } from '@marina/remote-auth';
import type { Db } from '../db.ts';

// 这三种记录类型鉴权包没有单独导出，但它的存储接口用到了；从接口上取，免得两边各写一份。
type PairingCode = Parameters<AuthStore['putPairingCode']>[0];
type ProofNonce = Parameters<AuthStore['putProofNonce']>[0];
type TicketRecord = Parameters<AuthStore['putTicket']>[0];

const SCHEMA: readonly string[] = [
  `
  CREATE TABLE auth_devices (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    data TEXT NOT NULL
  );
  CREATE UNIQUE INDEX auth_sessions_token ON auth_sessions(token_hash);
  CREATE TABLE auth_pairing_codes (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE UNIQUE INDEX auth_pairing_codes_hash ON auth_pairing_codes(code_hash);
  CREATE TABLE auth_tickets (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE auth_proof_nonces (
    session_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (session_id, hash)
  );
  `,
];

interface Row {
  data: string;
}

/** 过期的票据、用过的配对码、过期的随机数不用一直留着。 */
export function pruneAuth(db: Db, now: number): void {
  db.transaction(() => {
    db.raw.prepare('DELETE FROM auth_tickets WHERE expires_at < ?').run(now - 60 * 60_000);
    db.raw.prepare('DELETE FROM auth_pairing_codes WHERE expires_at < ?').run(now - 24 * 60 * 60_000);
    db.raw.prepare('DELETE FROM auth_proof_nonces WHERE expires_at < ?').run(now);
  });
}

/** 给 @marina/remote-auth 用的 SQLite 存储。所有方法都是同步的，和那个包的约定一致。 */
export class SqliteAuthStore implements AuthStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
    db.ensureSchema('auth', SCHEMA);
  }

  getDevice(deviceId: string): Device | null {
    return this.read<Device>('SELECT data FROM auth_devices WHERE id = ?', deviceId);
  }

  listDevices(): Device[] {
    return this.list<Device>('SELECT data FROM auth_devices ORDER BY rowid');
  }

  putDevice(device: Device): void {
    this.db.raw
      .prepare('INSERT INTO auth_devices (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(device.id, JSON.stringify(device));
  }

  getSession(sessionId: string): Session | null {
    return this.read<Session>('SELECT data FROM auth_sessions WHERE id = ?', sessionId);
  }

  getSessionByTokenHash(tokenHash: string): Session | null {
    return this.read<Session>('SELECT data FROM auth_sessions WHERE token_hash = ?', tokenHash);
  }

  listSessions(): Session[] {
    return this.list<Session>('SELECT data FROM auth_sessions ORDER BY rowid');
  }

  putSession(session: Session): void {
    this.db.raw
      .prepare(
        `INSERT INTO auth_sessions (id, token_hash, data) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, data = excluded.data`,
      )
      .run(session.id, session.tokenHash, JSON.stringify(session));
  }

  getPairingCode(id: string): PairingCode | null {
    return this.read<PairingCode>('SELECT data FROM auth_pairing_codes WHERE id = ?', id);
  }

  getPairingCodeByCodeHash(codeHash: string): PairingCode | null {
    return this.read<PairingCode>('SELECT data FROM auth_pairing_codes WHERE code_hash = ?', codeHash);
  }

  listPairingCodes(): PairingCode[] {
    return this.list<PairingCode>('SELECT data FROM auth_pairing_codes ORDER BY rowid');
  }

  putPairingCode(code: PairingCode): void {
    this.db.raw
      .prepare(
        `INSERT INTO auth_pairing_codes (id, code_hash, expires_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, data = excluded.data`,
      )
      .run(code.id, code.codeHash, code.expiresAt, JSON.stringify(code));
  }

  getTicket(jti: string): TicketRecord | null {
    return this.read<TicketRecord>('SELECT data FROM auth_tickets WHERE jti = ?', jti);
  }

  putTicket(ticket: TicketRecord): void {
    this.db.raw
      .prepare('INSERT INTO auth_tickets (jti, expires_at, data) VALUES (?, ?, ?) ON CONFLICT(jti) DO UPDATE SET data = excluded.data')
      .run(ticket.jti, ticket.expiresAt, JSON.stringify(ticket));
  }

  listProofNonces(sessionId: string): ProofNonce[] {
    return this.list<ProofNonce>('SELECT data FROM auth_proof_nonces WHERE session_id = ?', sessionId);
  }

  putProofNonce(nonce: ProofNonce): void {
    this.db.raw
      .prepare(
        `INSERT INTO auth_proof_nonces (session_id, hash, expires_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id, hash) DO UPDATE SET expires_at = excluded.expires_at, data = excluded.data`,
      )
      .run(nonce.sessionId, nonce.hash, nonce.expiresAt, JSON.stringify(nonce));
  }

  deleteProofNoncesBefore(sessionId: string, time: number): void {
    this.db.raw.prepare('DELETE FROM auth_proof_nonces WHERE session_id = ? AND expires_at <= ?').run(sessionId, time);
  }

  private read<T>(sql: string, ...args: (string | number)[]): T | null {
    const row = this.db.raw.prepare(sql).get(...args) as Row | undefined;
    return row === undefined ? null : (JSON.parse(row.data) as T);
  }

  private list<T>(sql: string, ...args: (string | number)[]): T[] {
    return (this.db.raw.prepare(sql).all(...args) as unknown as Row[]).map((row) => JSON.parse(row.data) as T);
  }
}
