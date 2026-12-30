import { createHash, randomUUID } from 'node:crypto';
import { RpcError, type BrowserPush, type PushStatus } from '@marina/contracts';
import { isQuietHours, renderContent, type NotificationContent } from '@marina/notify-core';
import { createRequire } from 'node:module';
import type { FetchLike, PushSubscription, VapidKeyPair } from '@marina/notify-webpush';
import type { AuthService } from '@marina/remote-auth';
import { invalid, recordOf, textOf } from '../params.ts';
import type { Connection } from '../rpc.ts';
import type { SettingsStore } from '../settings.ts';
import type { NoticeQueue } from './queue.ts';
import { systemVault, type PushVault } from './vault.ts';

// 读取通知和订阅状态无需装入浏览器推送协议。订阅检查与实际发送仍使用同一个实现。
const load = createRequire(import.meta.url);
const webPush = () => load('@marina/notify-webpush') as typeof import('@marina/notify-webpush');

export type PushServices = { vault?: PushVault; fetch?: FetchLike };
type Config = { id: string; subject: string; public_key: string };
type Subscriber = { id: string; session: string | null; expires: number | null; floor: number; retry_at: number };

function denied(): never { throw new RpcError('permission_denied', '请在本机或已配对的可操作设备上管理推送'); }
function contact(input: unknown) {
  if (typeof input !== 'string' || input.length > 300 || /[\s\u0000-\u001f]/.test(input)) invalid('请填写有效的推送联络地址');
  if (/^mailto:[^@?#]+@[^@?#]+\.[^@?#]+$/i.test(input)) return 'mailto:' + input.slice(7);
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.toString();
  } catch { /* 不向客户端回显原始输入。 */ }
  invalid('推送联络地址需要使用 mailto: 或 HTTPS');
}

// 浏览器上报的地址不可信。只允许指定推送服务的 HTTPS 地址，发送时禁用重定向。
export function allowedEndpoint(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname;
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
      url.href === value && url.pathname.length > 1 && (
        host === 'fcm.googleapis.com' || /^updates(?:-[a-z0-9]+)?\.push\.services\.mozilla\.com$/.test(host) ||
        /^[a-z0-9-]+\.push\.apple\.com$/.test(host) || /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/.test(host)
      );
  } catch { return false; }
}

function checked(raw: BrowserPush) {
  const endpoint = textOf(raw, 'endpoint', 2048);
  if (!allowedEndpoint(endpoint)) invalid('仅接受支持的浏览器推送服务地址');
  const keys = recordOf(raw.keys);
  const p256dh = textOf(keys, 'p256dh', 128);
  const auth = textOf(keys, 'auth', 48);
  const { fromBase64url, encryptPayload } = webPush();
  if (fromBase64url(auth)?.length !== 16 || fromBase64url(p256dh)?.length !== 65) invalid('订阅密钥格式不正确');
  try { encryptPayload(new Uint8Array(0), { p256dh, auth }); }
  catch { invalid('订阅密钥无效'); }
  const expires = raw.expiresAt ?? null;
  if (expires !== null && (!Number.isSafeInteger(expires) || expires <= Date.now())) invalid('订阅已过期');
  return { endpoint, keys: { p256dh, auth }, expires };
}

export class PushDelivery {
  private readonly notices: NoticeQueue;
  private readonly settings: SettingsStore;
  private readonly auth: AuthService;
  private readonly vault: PushVault;
  private readonly request: FetchLike;
  private readonly unsubscribe: () => void;
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly cancel = new AbortController();
  private cleaning = false;
  private busy = false;
  private generation = 0;
  private get db() { return this.notices.db.raw; }

  constructor(queue: NoticeQueue, environment: string, auth: AuthService, settings: SettingsStore, services: PushServices = {}) {
    this.notices = queue;
    this.settings = settings;
    this.auth = auth;
    this.vault = services.vault ?? systemVault(environment);
    this.request = services.fetch ?? (async (url, init) => {
      const response = await fetch(url, { method: 'POST', redirect: 'error', headers: init.headers, body: Buffer.from(init.body),
        signal: AbortSignal.any([this.cancel.signal, AbortSignal.timeout(9000)]) });
      await response.body?.cancel();
      return response;
    });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_host (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT, subject TEXT, public_key TEXT);
      CREATE TABLE IF NOT EXISTS push_subscriptions (id TEXT PRIMARY KEY, session TEXT, fingerprint TEXT UNIQUE NOT NULL,
        expires INTEGER, floor INTEGER NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS push_receipts (
        subscription TEXT REFERENCES push_subscriptions(id) ON DELETE CASCADE,
        revision INTEGER REFERENCES notifications(revision) ON DELETE CASCADE, PRIMARY KEY(subscription,revision));
      CREATE TABLE IF NOT EXISTS push_cleanup (id TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS push_remove AFTER DELETE ON push_subscriptions BEGIN
        INSERT OR IGNORE INTO push_cleanup VALUES(old.id);
      END;
      CREATE TRIGGER IF NOT EXISTS push_off AFTER DELETE ON push_host BEGIN
        INSERT OR IGNORE INTO push_cleanup VALUES(old.id);
        DELETE FROM push_subscriptions;
      END;
    `);
    this.unsubscribe = auth.onRevocation(event => {
      if (event.type === 'all') this.db.prepare('DELETE FROM push_subscriptions WHERE session IS NOT NULL').run();
      else this.db.prepare('DELETE FROM push_subscriptions WHERE session=?').run(event.sessionId);
      this.cleanup();
    });
  }

  private host() { return this.db.prepare('SELECT * FROM push_host').get() as Config | undefined; }
  private eligible(session: string) {
    const record = this.auth.listSessions().find(item => item.id === session);
    return !!record?.deviceId && record.kind === 'device' && this.auth.isSessionValid(session) &&
      record.scopes.includes('thread:read') && record.scopes.includes('thread:write');
  }
  private owner(conn: Connection) {
    if (conn.restrictToThread !== undefined || this.cancel.signal.aborted) denied();
    if (!conn.transport && !conn.sessionId) return null;
    if (!conn.sessionId || !this.eligible(conn.sessionId)) denied();
    return conn.sessionId;
  }
  private current(id: string) {
    const sub = this.db.prepare('SELECT * FROM push_subscriptions WHERE id=?').get(id) as Subscriber | undefined;
    if (!sub) return null;
    if ((sub.expires !== null && sub.expires <= Date.now()) || (sub.session && !this.eligible(sub.session))) {
      this.drop(id);
      return null;
    }
    return sub;
  }
  private drop(id: string) {
    this.db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(id);
    this.cleanup();
  }
  private track<T>(job: Promise<T>) {
    this.jobs.add(job);
    const finish = () => { this.jobs.delete(job); };
    void job.then(finish, finish);
    return job;
  }
  // 吊销先同步切断发送。凭据库锁住时只保留待删除的随机账号，之后再清理。
  cleanup() {
    if (this.cleaning || this.cancel.signal.aborted) return;
    const ids = this.db.prepare('SELECT id FROM push_cleanup').all();
    if (!ids.length) return;
    this.cleaning = true;
    void this.track((async () => {
      try {
        for (const { id } of ids) {
          if (this.cancel.signal.aborted) break;
          try {
            await this.vault.remove(String(id));
            this.db.prepare('DELETE FROM push_cleanup WHERE id=?').run(String(id));
          } catch { break; }
        }
      } finally { this.cleaning = false; }
    })());
  }
  sweep() {
    for (const row of this.db.prepare('SELECT id FROM push_subscriptions').all()) this.current(String(row.id));
    this.cleanup();
  }
  status(conn: Connection, id?: string): PushStatus {
    const session = this.owner(conn);
    const config = this.host();
    const registered = !!id && this.current(id)?.session === session;
    return { applicationServerKey: config?.public_key ?? null, registered, canManage: session === null,
      ...(session === null ? { host: { subject: config?.subject ?? null,
        count: Number(this.db.prepare('SELECT count(*) n FROM push_subscriptions').get()!.n),
        cleanupPending: Number(this.db.prepare('SELECT count(*) n FROM push_cleanup').get()!.n) } } : {}) };
  }
  private store<T>(value: object, commit: (id: string) => T) {
    if (this.busy) throw new RpcError('conflict', '正在保存推送设置，请稍后重试');
    this.busy = true;
    return this.track((async () => {
      const id = randomUUID();
      try {
        await this.vault.save(id, JSON.stringify(value));
        if (this.cancel.signal.aborted) denied();
        return commit(id);
      } catch (e) {
        this.db.prepare('INSERT OR IGNORE INTO push_cleanup VALUES(?)').run(id);
        this.cleanup();
        if (e instanceof RpcError) throw e;
        throw new RpcError('unavailable', '无法保存推送凭据，请检查系统凭据库');
      } finally { this.busy = false; }
    })());
  }
  async configure(conn: Connection, subject: string | null) {
    if (this.owner(conn) !== null) denied();
    const config = this.host();
    if (subject === null) {
      this.generation++;
      this.db.prepare('DELETE FROM push_host').run();
      this.cleanup();
    } else {
      const valid = contact(subject);
      if (config) this.db.prepare('UPDATE push_host SET subject=?').run(valid);
      else {
        const generation = this.generation;
        const pair = webPush().generateVapidKeyPair();
        await this.store(pair, id => {
          if (generation !== this.generation) throw new RpcError('conflict', '主机推送已停用');
          this.db.prepare('INSERT INTO push_host VALUES(1,?,?,?)').run(id, valid, pair.publicKey);
        });
      }
    }
    return this.status(conn);
  }
  async subscribe(conn: Connection, input: BrowserPush) {
    const session = this.owner(conn);
    const config = this.host();
    if (!config || input.applicationServerKey !== config.public_key) throw new RpcError('conflict', '请让主机开启 Web Push 并刷新设置');
    const { endpoint, keys, expires } = checked(input);
    const fingerprint = createHash('sha256').update(endpoint).digest('hex');
    const old = this.db.prepare('SELECT id,session FROM push_subscriptions WHERE fingerprint=?').get(fingerprint);
    if (old && this.current(String(old.id))) {
      if (old.session !== session) denied();
      return { id: String(old.id), created: false };
    }
    if (Number(this.db.prepare('SELECT count(*) n FROM push_subscriptions').get()!.n) >= 32) {
      throw new RpcError('conflict', '订阅已满，请先关闭不再使用的浏览器订阅');
    }
    return this.store({ endpoint, keys }, id => {
      if (this.owner(conn) !== session || this.host()?.id !== config.id) denied();
      this.db.prepare('INSERT INTO push_subscriptions(id,session,fingerprint,expires,floor) VALUES(?,?,?,?,?)')
        .run(id, session, fingerprint, expires, this.notices.revision());
      return { id, created: true };
    });
  }
  remove(conn: Connection, id: string) {
    const session = this.owner(conn);
    if (this.current(id)?.session === session) this.drop(id);
    return {};
  }

  private async send(id: string, config: Config, content: NotificationContent, revisions: readonly number[],
    key: () => Promise<VapidKeyPair>) {
    const prior = this.current(id);
    if (!prior || !this.notices.unsent(id, revisions, prior.floor).length) return true;
    if (prior.retry_at > Date.now() || (prior.session && !this.settings.get().networkAccess)) return false;
    const [vapid, stored] = await Promise.all([key(), this.vault.get(id)]);
    const subscription = JSON.parse(stored) as Pick<PushSubscription, 'endpoint' | 'keys'>;
    if (!allowedEndpoint(subscription.endpoint) || vapid.publicKey !== config.public_key) return false;
    // 凭据库可能等待解锁。发出前重新核对授权、收件箱、开关和隐私模式。
    const live = this.current(id);
    const active = this.host();
    const settings = this.settings.get();
    if (this.cancel.signal.aborted) return false;
    if (!live || active?.id !== config.id ||
      !settings.notifications.enabled || !settings.notifications.kinds[content.kind]) return true;
    if ((live.session && !settings.networkAccess) || isQuietHours(Date.now(), settings.notifications.quietHours)) return false;
    const records = this.notices.unsent(id, revisions, live.floor);
    if (!records.length) return true;
    const afterCursor = records[0]!.revision - 1;
    const message = renderContent({ kind: content.kind, records, afterCursor,
      privacyMode: settings.notifications.privacyMode || content.generic });
    // 只带相对位置，已处理、已静音以及不属于该订阅的记录不会混入合并提醒。
    const sparse = records.at(-1)!.revision - afterCursor !== records.length;
    const positions = sparse && records.length <= 512 ? records.map(r => r.revision - afterCursor).join('.') : '';
    const offsets = positions && positions.length <= 1024 ? positions : null;
    const { createWebPushSender, DEFAULT_URGENCY, serializeMessage } = webPush();
    const sender = createWebPushSender({ vapid, subject: active.subject, fetch: this.request });
    const outcome = await sender.send({ ...subscription, id, createdAt: 0, deviceId: null, expiresAt: live.expires },
      serializeMessage(sparse ? { ...message, offsets } : message, null), { urgency: DEFAULT_URGENCY[content.kind], topic: content.kind });
    if (!this.current(id)) return true;
    if (outcome.ok) {
      const mark = this.db.prepare('INSERT OR IGNORE INTO push_receipts(subscription,revision) VALUES(?,?)');
      for (const item of records) mark.run(id, item.revision);
      return true;
    }
    if (outcome.reason === 'gone' || outcome.reason === 'invalid') {
      this.drop(id);
      return true;
    }
    const delay = outcome.reason === 'rate_limited' ? Math.max(20000, outcome.retryAfterMs ?? 60000)
      : outcome.reason === 'rejected' ? 300000 : 15000;
    this.db.prepare('UPDATE push_subscriptions SET retry_at=? WHERE id=?').run(Date.now() + delay, id);
    return false;
  }

  async deliver(content: NotificationContent, revisions: readonly number[] = []) {
    const config = this.host();
    if (this.cancel.signal.aborted) throw new Error('推送已中断，重启后重试');
    if (!config) return;
    let pending: Promise<VapidKeyPair> | undefined;
    const key = () => pending ??= this.vault.get(config.id).then(raw => JSON.parse(raw) as VapidKeyPair);
    const jobs = this.db.prepare('SELECT id FROM push_subscriptions').all()
      .map(row => this.send(String(row.id), config, content, revisions, key));
    const results = await Promise.allSettled(jobs);
    if (results.some(result => result.status === 'rejected' || !result.value)) throw new Error('部分设备未送达');
  }
  async close() {
    this.unsubscribe();
    this.cancel.abort();
    while (this.jobs.size) await Promise.allSettled([...this.jobs]);
  }
}
