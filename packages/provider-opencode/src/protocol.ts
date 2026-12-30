/**
 * OpenCode 2 的线协议，全是纯函数：服务的启动参数、HTTP 接口的路径与请求体、事件流的切分与解码，
 * 以及权限、工具、用量怎么翻译成 Ruddan 的说法。
 *
 * 字段以官方 API 和本地 OpenCode 2.6.7 录制事件为准。验证范围见 README。
 */
import type { PermissionMode } from '@marina/contracts';
import type { PermissionRequestKind } from '@marina/provider-core';

/** OpenCode 的 HTTP 接口只认这一种认证：用户名固定，密码是服务进程启动时拿到的那一个。 */
export const OPENCODE_USERNAME = 'opencode';

/** 凭证按 UTF-8 编码后再做 Base64，不是 Latin-1。 */
export function basicAuthorization(password: string): string {
  return `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`, 'utf8').toString('base64')}`;
}

/** 服务只监听本机回环地址，端口由驱动挑一个空闲的。 */
export const LOOPBACK = '127.0.0.1';

export function serverUrl(port: number): string {
  return `http://${LOOPBACK}:${port}`;
}

/** 一个请求的应答。正文原样留着，怎么解读由调用方按状态码和内容类型决定。 */
export interface HttpReply {
  status: number;
  contentType: string;
  body: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

export function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 一列字符串。里面混了别的类型就当没有。 */
export function stringArrayField(record: Record<string, unknown>, key: string): string[] | null {
  const value = record[key];
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? [...value] : null;
}

function jsonOf(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function errorPart(body: string, key: string): string | null {
  const parsed = jsonOf(body);
  if (parsed === null) return null;
  return stringField(parsed, key) ?? (isRecord(parsed.data) ? stringField(parsed.data, key) : null);
}

/** 提供方自己给错误起的名字，例如 `UnauthorizedError`、`PermissionNotFoundError`。 */
export function errorTag(body: string): string | null {
  return errorPart(body, '_tag');
}

export function errorMessage(body: string): string | null {
  return errorPart(body, 'message');
}

/** 把一个失败的应答说成人话。不带上应答的全文，更不带上任何凭证。 */
export function describeReply(what: string, reply: HttpReply): string {
  const tag = errorTag(reply.body);
  const message = errorMessage(reply.body);
  const detail = [tag, message].filter((part) => part !== null && part !== '').join('：');
  if (reply.status === 401) return `${what}：OpenCode 服务不认这个密码${detail === '' ? '' : `（${detail}）`}`;
  return `${what}：OpenCode 服务返回 HTTP ${reply.status}${detail === '' ? '' : `（${detail}）`}`;
}

/** 提供方报的错：`{ type, message, status?, retryAfterMs? }`。 */
export function describeProviderError(error: unknown): string {
  if (!isRecord(error)) return 'OpenCode 报了一个错误，但没说明是什么';
  const message = stringField(error, 'message');
  const type = stringField(error, 'type');
  const status = numberField(error, 'status');
  const head = message ?? 'OpenCode 报了一个错误，但没说明是什么';
  const extras = [type === null ? null : `类型 ${type}`, status === null ? null : `HTTP ${status}`].filter(
    (part): part is string => part !== null,
  );
  return extras.length === 0 ? head : `${head}（${extras.join('，')}）`;
}

// ---------------------------------------------------------------------------
// 代际识别
// ---------------------------------------------------------------------------

export type Generation = 'v2' | 'v1';

/**
 * 看 `/api/info` 和 `/global/health` 两个应答判断对面是哪一代。
 * 第二代：`/api/info` 给 JSON `{ version, pid, urls, paths }`；
 * 第一代：不认识 `/api/info`，给它网页，但 `/global/health` 给 JSON `{ healthy, version }`。
 * 两个都还没准备好时返回 null。
 */
export function generationFromProbes(info: HttpReply, health: HttpReply | null): { generation: Generation; version: string } | null {
  const looksJson = (reply: HttpReply): boolean => reply.status === 200 && reply.contentType.includes('json');
  if (looksJson(info)) {
    const version = serverVersion(info.body);
    if (version !== null) return { generation: 'v2', version };
  }
  if (health !== null && looksJson(health)) {
    const version = serverVersion(health.body);
    if (version !== null) return { generation: 'v1', version };
  }
  return null;
}

function serverVersion(body: string): string | null {
  const parsed = jsonOf(body);
  return parsed === null ? null : stringField(parsed, 'version');
}

/** 仅用于刚启动的回环服务的 /api/info 探测。Node fetch 把底层连接错误放在 TypeError.cause。 */
export function isNotListeningYet(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const failure = error instanceof TypeError && !('code' in error) && error.cause instanceof Error ? error.cause : error;
  if ('address' in failure && failure.address !== LOOPBACK) return false;
  const code = 'code' in failure ? failure.code : undefined;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET';
}

export interface ServerInfo {
  version: string;
  pid: number | null;
}

/** `/api/info` 的正文。不是第二代给的那个形状时返回 null。 */
export function parseServerInfo(body: string): ServerInfo | null {
  const parsed = jsonOf(body);
  if (parsed === null) return null;
  const version = stringField(parsed, 'version');
  if (version === null) return null;
  const pid = numberField(parsed, 'pid');
  return { version, pid: pid !== null && Number.isInteger(pid) ? pid : null };
}

// ---------------------------------------------------------------------------
// 事件流（SSE）
// ---------------------------------------------------------------------------

export interface SseFrame {
  /** `event:` 那一行；没给时按规范叫 message。 */
  event: string;
  /** 几行 `data:` 用换行接起来。 */
  data: string;
  id: string | null;
}

/**
 * 把一段一段到达的文本切成一条条事件。按事件流的规范来：空行结束一条事件，冒号开头的行是注释，
 * 换行可以是 LF、CRLF 或单独的 CR。半个换行停在两段之间也不会切错。
 */
export class SseParser {
  private line = '';
  private data: string[] = [];
  private event = '';
  private id: string | null = null;
  private pendingCr = false;
  private first = true;

  push(chunk: string): SseFrame[] {
    const frames: SseFrame[] = [];
    let text = this.pendingCr ? `\r${chunk}` : chunk;
    this.pendingCr = false;
    if (this.first) {
      this.first = false;
      text = text.replace(/^\uFEFF/, '');
    }
    // 结尾的 CR 可能是 CRLF 被切成了两段，先留着，等下一段来了再定。
    if (text.endsWith('\r')) {
      this.pendingCr = true;
      text = text.slice(0, -1);
    }
    let rest = text;
    while (rest !== '') {
      const match = /[\r\n]/.exec(rest);
      if (match === null) {
        this.line += rest;
        break;
      }
      const at = match.index;
      this.line += rest.slice(0, at);
      const width = rest[at] === '\r' && rest[at + 1] === '\n' ? 2 : 1;
      rest = rest.slice(at + width);
      const frame = this.nextLine();
      if (frame !== null) frames.push(frame);
    }
    return frames;
  }

  /** 流结束时调用：最后一条事件后面可能没有空行。 */
  flush(): SseFrame | null {
    const frame = this.nextLine();
    return frame ?? (this.data.length === 0 ? null : this.dispatch());
  }

  private nextLine(): SseFrame | null {
    const line = this.line;
    this.line = '';
    if (line === '') {
      if (this.data.length === 0) {
        this.event = '';
        return null;
      }
      return this.dispatch();
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id' && !value.includes('\0')) this.id = value;
    return null;
  }

  private dispatch(): SseFrame | null {
    if (this.data.length === 0) return null;
    const frame = { event: this.event === '' ? 'message' : this.event, data: this.data.join('\n'), id: this.id };
    this.data = [];
    this.event = '';
    return frame;
  }
}

/** 一条解码后的事件。只把各个事件共有的外层拆开，`data` 原样交给会话按类型取用。 */
export interface ServerEvent {
  type: string;
  id: string | null;
  created: number | null;
  /** 事件属于哪个目录；提供方没给时为 null。 */
  directory: string | null;
  data: Record<string, unknown>;
}

export type DecodedEvent = { ok: true; event: ServerEvent } | { ok: false; reason: string };

/**
 * 一条事件流里的记录 → 事件。正文是事件本身的 JSON：`{ type, id, created, location?, durable?, data }`。
 * 解不开的如实说解不开，由调用方决定跳过还是断开，不猜。
 */
export function decodeEvent(frame: SseFrame): DecodedEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    return { ok: false, reason: '正文不是合法的 JSON' };
  }
  if (!isRecord(parsed)) return { ok: false, reason: '正文不是对象' };
  const type = stringField(parsed, 'type') ?? (frame.event === 'message' ? null : frame.event);
  if (type === null || type === '') return { ok: false, reason: '没有事件类型' };
  const location = parsed.location;
  return {
    ok: true,
    event: {
      type,
      id: stringField(parsed, 'id'),
      created: numberField(parsed, 'created'),
      directory: isRecord(location) ? stringField(location, 'directory') : null,
      data: isRecord(parsed.data) ? parsed.data : {},
    },
  };
}

// ---------------------------------------------------------------------------
// 启动命令
// ---------------------------------------------------------------------------

/** 这几个参数由驱动负责：只许监听本机回环地址，端口由驱动挑。 */
const DRIVER_OWNED_FLAGS = ['--hostname', '--port', '--cors', '--mdns'];
/** 这几个参数会让 OpenCode 去连别的服务，或者把自己登记成用户的后台服务，都不能写。 */
const OTHER_SERVICE_FLAGS = ['--standalone', '--server', '--service', '--stdio'];

/** 核对之后剩下的命令：程序和用户自己的参数，没有 serve，也没有驱动负责的那几个。 */
export interface ServeCommand {
  binary: string;
  args: string[];
}

/**
 * 核对要启动的命令。
 * 命令写成“opencode serve …”或者只给程序名都行；别的子命令不行——这里要的是一个本地 HTTP 服务。
 * 端口要等挑好空闲的才知道，所以核对和拼参数分成两步：先核对（同步抛错），再拼。
 */
export function parseServeCommand(command: readonly string[]): ServeCommand {
  const [binary, ...rest] = command;
  if (binary === undefined) throw new Error('command is empty');
  const args: string[] = [];
  let sawServe = false;
  /** 上一个是不认识的开关，它后面跟着的是它的值，不当成子命令。 */
  let takesValue = false;
  for (const arg of rest) {
    if (takesValue && !arg.startsWith('-')) {
      args.push(arg);
      takesValue = false;
      continue;
    }
    if (arg.startsWith('-')) {
      const name = arg.split('=', 1)[0] ?? arg;
      if (DRIVER_OWNED_FLAGS.includes(name)) {
        throw new Error(`参数“${name}”由驱动负责，不能写在命令里：服务只监听本机回环地址，端口由驱动挑选`);
      }
      if (OTHER_SERVICE_FLAGS.includes(name)) {
        throw new Error(`参数“${name}”会让 OpenCode 连到别的服务上，不能写在命令里`);
      }
      args.push(arg);
      takesValue = !arg.includes('=') && name !== '--print-logs';
      continue;
    }
    if (arg === 'serve') {
      if (sawServe) throw new Error('命令里写了两个 serve');
      sawServe = true;
      continue;
    }
    throw new Error(`这里要的是 OpenCode 的本地 HTTP 服务，命令写成“opencode serve …”或者只给程序名；现在多了“${arg}”`);
  }
  return { binary, args };
}

/** 拼出真正启动的命令：只监听本机回环地址的一个空闲端口。 */
export function serveCommand(command: ServeCommand, port: number): string[] {
  return [command.binary, 'serve', `--hostname=${LOOPBACK}`, `--port=${port}`, ...command.args];
}

/** 核对并拼出启动命令，一步到位。 */
export function buildServeCommand(command: readonly string[], port: number): string[] {
  return serveCommand(parseServeCommand(command), port);
}

// ---------------------------------------------------------------------------
// 权限
// ---------------------------------------------------------------------------

/** OpenCode 的一条权限规则。 */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/**
 * 监督：命令、改文件、碰工作区之外的目录都要来问。这一套只作用于本会话，不改用户自己的配置。
 * “自动接受编辑”也用它：改文件的请求照样来问，由 Ruddan 按线程的模式替人放行并留痕。
 */
const ASK_EVERYTHING: readonly PermissionRule[] = [
  { action: 'shell', resource: '*', effect: 'ask' },
  { action: 'edit', resource: '*', effect: 'ask' },
  { action: 'external_directory', resource: '*', effect: 'ask' },
];

/** 完全访问：本会话内什么都不问。只在线程明确选了这个模式时才用，线程默认是监督。 */
const ALLOW_EVERYTHING: readonly PermissionRule[] = [{ action: '*', resource: '*', effect: 'allow' }];

export function permissionRulesFor(mode: PermissionMode | null | undefined): readonly PermissionRule[] {
  return mode === 'fullAccess' ? ALLOW_EVERYTHING : ASK_EVERYTHING;
}

/** 一条权限请求。 */
export interface PermissionAsk {
  requestId: string;
  sessionID: string;
  action: string;
  resources: string[];
  /** 选“总是允许”时提供方会记住的模式。空的话就没有这个选项。 */
  save: string[];
  message: string | null;
}

/** 答复的三种说法，就是提供方自己的三个词，原样透传（FR-PRM-03）。 */
export type PermissionDecision = 'once' | 'always' | 'reject';

/**
 * 审批卡上的选项。标识就是提供方自己的说法，不改写（FR-PRM-03）。
 * 请求说明了会记住哪些模式（save）时才给“总是允许”：它会写进用户自己的 OpenCode，同一工作区的别的会话也跟着生效，所以标签里写明。
 */
export function permissionOptions(ask: PermissionAsk): { id: string; label: string }[] {
  const options: { id: string; label: string }[] = [{ id: 'once', label: '允许这一次' }];
  if (ask.save.length > 0) {
    options.push({ id: 'always', label: '总是允许（OpenCode 会记住，同一工作区的会话都生效）' });
  }
  options.push({ id: 'reject', label: '拒绝' });
  return options;
}

/** 每个选项是放行还是拒绝。“总是允许”排在“允许这一次”后面：替人放行时永远取第一个，不会替人记住任何东西。 */
export const OPTION_OUTCOMES: Readonly<Record<string, 'allow' | 'deny'>> = { once: 'allow', always: 'allow', reject: 'deny' };

/** 请求的类别。只认得准的两类：改文件（edit）和执行命令（shell）。其余不填，一律问人。 */
export function permissionKind(action: string): PermissionRequestKind | undefined {
  if (action === 'edit') return 'fileEdit';
  if (action === 'shell') return 'command';
  return undefined;
}

/** 请求里涉及的确切文件。只有“改文件”和“碰工作区之外的目录”两类请求的 resources 是路径。 */
export function permissionPaths(ask: PermissionAsk): string[] | null {
  return ask.action === 'edit' || ask.action === 'external_directory' ? ask.resources : null;
}

/** 给人看的一行：做什么、涉及什么，都是提供方的原话。 */
export function describePermission(ask: PermissionAsk): string {
  const what = ask.action;
  if (ask.resources.length === 0) return ask.message ?? what;
  return `${what}：${ask.resources.join('、')}${ask.message === null ? '' : `（${ask.message}）`}`;
}

/** 拒绝时交给智能体的说明。不带说明的拒绝会让 OpenCode 把整轮执行当成取消，所以总是带上。 */
export function declinedMessage(ask: PermissionAsk, feedback: string | null): string {
  const target = ask.resources.length === 0 ? '' : `（${ask.resources.join(', ')}）`;
  if (feedback === null || feedback.trim() === '') {
    return `用户拒绝了这次 ${ask.action} 请求${target}。不要原样重试；跳过它继续，或者问用户怎么办。`;
  }
  return `用户拒绝了这次 ${ask.action} 请求${target}，并说明：“${feedback.trim()}”。不要原样重试；照这个说明继续，或者问用户怎么办。`;
}

// ---------------------------------------------------------------------------
// 工具与用量
// ---------------------------------------------------------------------------

/** 工具结果里的内容：文字片段原样取，文件片段只说出是什么。 */
export function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    const kind = stringField(part, 'type');
    if (kind === 'text') {
      const text = stringField(part, 'text');
      if (text !== null) parts.push(text);
    } else if (kind === 'file') {
      const name = stringField(part, 'name') ?? stringField(part, 'mime') ?? '文件';
      parts.push(`[文件 ${name}]`);
    }
  }
  return parts.join('\n');
}

/** 工具调用的一行摘要：常见的几样取最要紧的那个字段，其余原样压成一行。 */
export function toolSummary(name: string, input: unknown): string {
  // 输入是流水结束时的全文（一段 JSON）：先解开再找字段。
  const source = typeof input === 'string' ? parseObject(input) ?? input : input;
  if (isRecord(source)) {
    for (const key of ['command', 'filePath', 'file_path', 'path', 'url', 'pattern', 'query', 'description']) {
      const value = stringField(source, key);
      if (value !== null && value.trim() !== '') return clip(value, 400);
    }
    return clip(JSON.stringify(source), 400);
  }
  return typeof source === 'string' && source.trim() !== '' ? clip(source, 400) : name;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface StepUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

/** 输入总数已含缓存读写。单列缓存只用于定价，输出含推理。 */
export function usageOf(tokens: unknown): StepUsage | null {
  if (!isRecord(tokens)) return null;
  const input = numberField(tokens, 'input');
  const output = numberField(tokens, 'output');
  // 连输入输出都没有，就不算一份用量。
  if (input === null || output === null) return null;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const count = (value: number | null): number => (value === null ? 0 : Math.max(0, value));
  const cachedTokens = count(numberField(cache, 'read'));
  const cacheWriteTokens = count(numberField(cache, 'write'));
  return {
    inputTokens: Math.max(0, input) + cachedTokens + cacheWriteTokens,
    outputTokens: Math.max(0, output) + count(numberField(tokens, 'reasoning')),
    ...(cachedTokens ? { cachedTokens } : {}),
    ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
  };
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
