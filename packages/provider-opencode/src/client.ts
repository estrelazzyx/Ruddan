/**
 * OpenCode 2 本地 HTTP 接口的客户端：发请求、读事件流。只有驱动用得到的那几个接口。
 * 传输是注入的（默认用 Node 自带的 fetch），所以测试里可以换成别的实现，或者对着假的提供方走真实的 HTTP。
 */
import {
  basicAuthorization,
  decodeEvent,
  describeReply,
  errorTag,
  isRecord,
  parseServerInfo,
  SseParser,
  stringField,
  type HttpReply,
  type PermissionDecision,
  type PermissionRule,
  type ServerEvent,
  type ServerInfo,
} from './protocol.ts';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface Transport {
  /** 发一个请求。连不上对方时抛错；HTTP 的错误状态照常返回，由调用方解读。 */
  request(method: HttpMethod, url: string, headers: Record<string, string>, body?: string, signal?: AbortSignal): Promise<HttpReply>;
  /** 读一个流式应答的正文，一块一块地给。对方拒绝时抛 StreamRejected。 */
  stream(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
}

const REQUEST_TIMEOUT_MS = 15_000;

/** 对方拒绝了订阅事件流的请求。 */
export class StreamRejected extends Error {
  readonly status: number;
  readonly reply: HttpReply;

  constructor(status: number, reply: HttpReply) {
    super(describeReply('订阅事件流被拒绝', reply));
    this.name = 'StreamRejected';
    this.status = status;
    this.reply = reply;
  }
}

async function* readBytes(body: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
  if (body === null) return;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value !== undefined && value.byteLength > 0) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** 真正走网络的传输。只用 Node 自带的 fetch，没有任何依赖。 */
export const fetchTransport: Transport = {
  async request(method, url, headers, body, signal) {
    const limit = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(url, { method, headers, body, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, limit]) : limit });
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', body: await response.text() };
  },
  async stream(url, headers, signal) {
    const response = await fetch(url, { headers, signal, cache: 'no-store', redirect: 'error' });
    if (!response.ok) {
      const reply = { status: response.status, contentType: response.headers.get('content-type') ?? '', body: await response.text() };
      throw new StreamRejected(response.status, reply);
    }
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw new Error('OpenCode 没有返回事件流');
    }
    return readBytes(response.body);
  },
};

/** 接口回了一个错误状态。message 已经说成人话，不含凭证。 */
export class OpenCodeApiError extends Error {
  readonly status: number;
  readonly tag: string | null;

  constructor(message: string, status: number, tag: string | null) {
    super(message);
    this.name = 'OpenCodeApiError';
    this.status = status;
    this.tag = tag;
  }
}

export interface SessionInfo {
  id: string;
  outcome: 'succeeded' | 'failed' | 'interrupted' | null;
  parentID: string | null;
  directory: string | null;
  title: string | null;
  permissions: PermissionRule[] | null;
}

export interface CreateSessionInput {
  /** 会话在哪个目录里工作。 */
  directory: string;
  /** 本会话的权限规则，只作用于本会话。 */
  permissions: readonly PermissionRule[];
}

export interface OpenCodeClientOptions {
  baseUrl: string;
  password: string;
  transport?: Transport;
  signal?: AbortSignal;
}

export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly transport: Transport;
  private readonly signal?: AbortSignal;
  /** 每个请求都带的请求头。密码只在这里出现，不进日志、不进错误信息。 */
  private readonly auth: Record<string, string>;

  constructor(options: OpenCodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.transport = options.transport ?? fetchTransport;
    this.signal = options.signal;
    this.auth = { authorization: basicAuthorization(options.password) };
  }

  /** 原样发出一个请求，不解读。启动时要靠 `/api/info` 的应答分辨对面是哪一代。 */
  probe(path: string): Promise<HttpReply> {
    return this.transport.request('GET', `${this.baseUrl}${path}`, this.auth, undefined, this.signal);
  }

  /** 服务是谁：版本与进程号。只有第二代服务答得出这个。 */
  async info(): Promise<ServerInfo> {
    const reply = await this.ok('GET', '/api/info', undefined, '读取服务信息');
    const info = parseServerInfo(reply.body);
    if (info === null) throw new OpenCodeApiError('读取服务信息：/api/info 的应答不是 OpenCode 2 的形状', reply.status, null);
    return info;
  }

  /** 新建一个会话。 */
  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    const reply = await this.ok(
      'POST',
      '/api/session',
      { location: { directory: input.directory }, permissions: [...input.permissions] },
      '新建会话',
    );
    const session = sessionInfoOf(reply.body);
    if (session === null) throw new OpenCodeApiError('新建会话：应答里没有会话', reply.status, null);
    return session;
  }

  /** 取一个会话。已经没有了时返回 null。 */
  async getSession(sessionId: string): Promise<SessionInfo | null> {
    const reply = await this.call('GET', `/api/session/${encodeURIComponent(sessionId)}`);
    if (reply.status === 404 && errorTag(reply.body) === 'SessionNotFoundError') return null;
    if (reply.status < 200 || reply.status >= 300) {
      throw new OpenCodeApiError(describeReply('查找会话', reply), reply.status, errorTag(reply.body));
    }
    const session = sessionInfoOf(reply.body);
    if (session === null) throw new OpenCodeApiError('查找会话：应答里没有会话', reply.status, null);
    return session;
  }

  /** 重连后先查当前服务正在执行的会话。缺席时才有必要读它最近一次执行的结果。 */
  async execution(sessionId: string): Promise<'running' | SessionInfo['outcome']> {
    const reply = await this.ok('GET', '/api/session/active', undefined, '读取活动会话');
    const data = jsonOf(reply.body)?.data;
    if (!isRecord(data)) throw new Error('服务没有返回活动会话列表');
    if (Object.hasOwn(data, sessionId)) return 'running';
    const info = await this.getSession(sessionId);
    if (info && info.id !== sessionId) throw new Error('返回了不同的会话');
    return info?.outcome ?? null;
  }

  /** 只更新此会话的规则。调用方还需重新读取确认服务已采纳。 */
  async setPermissions(sessionId: string, permissions: readonly PermissionRule[]) {
    await this.ok('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { permissions }, '更新会话权限');
  }

  /**
   * 发一条消息。接口在消息排进队列时就返回，不等智能体做完；后面的事靠事件流（`session.execution.*`）。
   * 回合还在进行时用 `steer`：插进当前这一轮，而不是另起一轮。
   */
  async prompt(sessionId: string, text: string, delivery: 'steer' | null = null): Promise<void> {
    await this.ok(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      delivery === null ? { text } : { text, delivery },
      '发送消息',
    );
  }

  /**
   * 打断当前这一轮。返回 false 表示当时没有在跑的东西；
   * 应答里没有 interrupted 这个字段时返回 null（说明不了），调用方不要把它当成“已经打断”。
   */
  async interrupt(sessionId: string): Promise<boolean | null> {
    const reply = await this.ok('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, undefined, '打断');
    const interrupted = jsonOf(reply.body)?.interrupted;
    return typeof interrupted === 'boolean' ? interrupted : null;
  }

  /** 答复一条权限请求。 */
  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
    message: string | null,
  ): Promise<void> {
    await this.ok(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      message === null ? { decision } : { decision, message },
      '答复权限请求',
    );
  }

  /**
   * 这个目录下还挂着的权限请求，主会话的和子会话的都在，形状和 `permission.asked` 的 data 一样。
   * 事件流重新接上之后用它补报，断开期间提的请求就不会错过。
   */
  async pendingPermissions(directory: string): Promise<Record<string, unknown>[]> {
    const query = new URLSearchParams({ 'location[directory]': directory });
    const reply = await this.ok('GET', `/api/permission/request?${query.toString()}`, undefined, '读取待处理的权限请求');
    const data = jsonOf(reply.body)?.data;
    if (!Array.isArray(data) || !data.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.sessionID === 'string')) {
      throw new Error('服务没有返回有效的审批列表');
    }
    return data;
  }

  /**
   * 订阅事件流。一条一条地给；流被对方关掉时正常结束，网络出错时抛错。要不要重连由调用方决定。
   * 这条流按官方说法是“易失的”：读得慢会溢出、断开期间的事件会丢。
   * 连接建立起来（对方应了响应头）时调一次 onOpen：订阅从这一刻起生效。
   */
  async *events(signal: AbortSignal, onOpen?: () => void): AsyncGenerator<ServerEvent, void, void> {
    const chunks = await this.transport.stream(`${this.baseUrl}/api/event`, { ...this.auth, accept: 'text/event-stream' }, signal);
    onOpen?.();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    for await (const chunk of chunks) {
      for (const frame of parser.push(decoder.decode(chunk, { stream: true }))) yield* decoded(frame);
    }
    const last = parser.flush();
    if (last !== null) yield* decoded(last);
  }

  private async call(method: HttpMethod, path: string, body?: unknown): Promise<HttpReply> {
    const headers: Record<string, string> = { ...this.auth };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return this.transport.request(method, `${this.baseUrl}${path}`, headers, body === undefined ? undefined : JSON.stringify(body), this.signal);
  }

  private async ok(method: HttpMethod, path: string, body: unknown, what: string): Promise<HttpReply> {
    const reply = await this.call(method, path, body);
    if (reply.status < 200 || reply.status >= 300) {
      throw new OpenCodeApiError(describeReply(what, reply), reply.status, errorTag(reply.body));
    }
    return reply;
  }
}

function* decoded(frame: Parameters<typeof decodeEvent>[0]): Generator<ServerEvent> {
  const result = decodeEvent(frame);
  if (result.ok) yield result.event;
}

function jsonOf(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sessionInfoOf(body: string): SessionInfo | null {
  const parsed = jsonOf(body);
  const data = parsed === null ? null : parsed.data;
  if (!isRecord(data)) return null;
  const id = stringField(data, 'id');
  if (id === null) return null;
  const parentID = stringField(data, 'parentID');
  const location = isRecord(data.location) ? stringField(data.location, 'directory') : null;
  const title = stringField(data, 'title');
  const permissions = Array.isArray(data.permissions) && data.permissions.every(p =>
    isRecord(p) && typeof p.action === 'string' && typeof p.resource === 'string' &&
    (p.effect === 'allow' || p.effect === 'deny' || p.effect === 'ask')) ? data.permissions as PermissionRule[] : null;
  const outcome = data.outcome === 'succeeded' || data.outcome === 'failed' || data.outcome === 'interrupted' ? data.outcome : null;
  return { id, parentID, directory: location, title, permissions, outcome };
}
