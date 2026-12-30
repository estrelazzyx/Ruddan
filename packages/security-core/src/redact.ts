/**
 * 脱敏（FR-SEC-03：日志、遥测、错误信息、套接字地址里不得出现令牌与密钥；7.5：结构化日志，自动脱敏）。
 *
 * 两层：先按调用方登记的密钥值做精确掩码（可靠的一层），再按常见形态兜底（尽力而为的一层）。
 * 所以调用方把交出去的密钥登记进来，比指望形态识别靠得住。
 * redact 永不抛错，也不调用输入对象上的取值器。
 */

export const PLACEHOLDER = '[REDACTED]';
/** 比这更短的值不做精确掩码，否则会把正常文本弄花。登记时直接拒绝。 */
export const MIN_SECRET_LENGTH = 8;

const SECRET_NAMES = new Set([
  'token',
  'accesstoken',
  'refreshtoken', // security-allow(credentials): 脱敏用的键名清单，只用来把日志里这些键对应的值掩掉；Ruddan 不读取、不保存任何凭据
  'idtoken',
  'authtoken',
  'sessiontoken',
  'apikey',
  'secret',
  'clientsecret',
  'signingsecret',
  'password',
  'passwd',
  'privatekey',
  'signingkey',
  'authorization',
  'cookie',
  'setcookie',
  'credential',
  'credentials',
]);
/** 名字以 token 结尾、其实只是分页游标的键。 */
const NOT_SECRET_NAMES = new Set(['nexttoken', 'pagetoken', 'nextpagetoken', 'continuationtoken']);
const SECRET_SUFFIX = /(?:apikey|secret|password|passwd|privatekey|token)$/;

/** 键名本身是否说明「值是密钥」。比较前先转小写并去掉 `_`、`-`、`.`。 */
export function isSecretKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[_\-.]/g, '');
  if (NOT_SECRET_NAMES.has(name)) return false;
  return SECRET_NAMES.has(name) || SECRET_SUFFIX.test(name);
}

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/** 值是多段式或不定形的请求头：整行到末尾都算值（引号里的值只到引号为止）。 */
const HEADER_LINE =
  /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-auth-token)(["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"?|'[^'\r\n]*'?|[^\r\n]*)/gi;
const KEY_VALUE = /("?)([A-Za-z_][\w\-.]*)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"?|'[^'\r\n]*'?|[^\s"',;&}\]\r\n]+)/g;
/** 认证方案前缀后面的值。要求够长且带数字，免得把「Basic authentication」这类普通词组当成令牌。 */
const SCHEME =
  /\b(Bearer|Basic|Digest|Token)\s+(?=[A-Za-z0-9\-._~+/=]*\d)[A-Za-z0-9\-._~+/=]{12,}/gi;
const TOKEN_SHAPES =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

function wrapped(value: string): string {
  if (value.startsWith('"')) return `"${PLACEHOLDER}"`;
  if (value.startsWith("'")) return `'${PLACEHOLDER}'`;
  return PLACEHOLDER;
}

function maskPatterns(text: string): string {
  let out = text.replace(PEM_BLOCK, PLACEHOLDER);
  // 先于「键值」一步：Authorization: Bearer … 的值是两段，先掩掉方案后面的令牌，键值那一步才能把整值收干净。
  out = out.replace(SCHEME, `$1 ${PLACEHOLDER}`);
  out = out.replace(KEY_VALUE, (match, ...args: unknown[]) => {
    const [quote, key, glue, value] = args as [string, string, string, string];
    return isSecretKey(key) ? `${quote}${key}${quote}${glue}${wrapped(value)}` : match;
  });
  out = out.replace(TOKEN_SHAPES, PLACEHOLDER);
  out = out.replace(URL_IN_TEXT, (url) => redactSocketAddress(url));
  // 请求头放最后：它的值是「到行尾为止」，晚一点跑才不会把同一行里别的键值一起吞掉。
  out = out.replace(HEADER_LINE, (match, ...args: unknown[]) => {
    const [key, glue, value] = args as [string, string, string];
    return `${key}${glue}${wrapped(value)}`;
  });
  return out;
}

function maskText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.split(secret).join(PLACEHOLDER);
  }
  return maskPatterns(out);
}

function assertMaskable(secret: string | Uint8Array): void {
  const length = typeof secret === 'string' ? secret.length : secret.byteLength;
  if (length < MIN_SECRET_LENGTH) {
    throw new TypeError(`密钥太短（少于 ${MIN_SECRET_LENGTH} 个字符），精确掩码会把正常文本弄花`);
  }
}

/** 同一个密钥在文本里可能的样子：原样、JSON 转义之后、URL 编码之后；字节形式的还有 base64 与十六进制。 */
function variantsOf(secret: string | Uint8Array): string[] {
  assertMaskable(secret);
  const out: string[] = [];
  if (typeof secret !== 'string') {
    const bytes = Buffer.from(secret);
    out.push(bytes.toString('base64'), bytes.toString('hex'));
    try {
      out.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      // 不是合法的 UTF-8 文本，只会以编码后的形式出现。
    }
  } else {
    out.push(secret);
    const json = JSON.stringify(secret);
    if (json !== undefined) out.push(json.slice(1, -1));
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out.push(encoded);
  }
  return out
    .filter((variant) => variant.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

/** 把文本里出现的已知密钥值全部掩掉。 */
export function maskKnownSecrets(text: string, secrets: Iterable<string | Uint8Array>): string {
  let out = text;
  for (const secret of secrets) {
    for (const variant of variantsOf(secret)) {
      if (out.includes(variant)) out = out.split(variant).join(PLACEHOLDER);
    }
  }
  return out;
}

/**
 * 套接字地址脱敏：去掉用户信息、查询串和片段。长连接的票据就在查询串里（FR-RMT-07）。
 * 查询串或片段存在时留一个占位，方便排障时看出「这里本来带了参数」。
 */
export function redactSocketAddress(address: string): string {
  const trimmed = address.trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed);
  } catch {
    // 没有协议头的写法（host:port/path?ticket=…）解析不了，按字面处理。
  }
  // 没有协议头的写法还会被当成一个叫 host 的协议，解析出来没有主机，同样按字面处理。
  if (parsed !== null && parsed.host !== '') {
    const userinfo = parsed.username || parsed.password ? `${PLACEHOLDER}@` : '';
    const tail = parsed.search || parsed.hash ? `?${PLACEHOLDER}` : '';
    return `${parsed.protocol}//${userinfo}${parsed.host}${parsed.pathname}${tail}`;
  }
  const withoutUserInfo = trimmed.replace(/^[^/?#]*@/, `${PLACEHOLDER}@`);
  const [head, ...rest] = withoutUserInfo.split(/[?#]/);
  return rest.length > 0 ? `${head ?? ''}?${PLACEHOLDER}` : (head ?? '');
}

function sanitizeObject(source: object, secrets: readonly string[], seen: WeakMap<object, unknown>): unknown {
  const out: Record<string, unknown> = {};
  seen.set(source, out);
  for (const key of Object.keys(source)) {
    // 只读数据属性，不调用取值器：取值器可能有副作用，也可能抛错。
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    const item: unknown = descriptor && 'value' in descriptor ? descriptor.value : '[Getter]';
    Object.defineProperty(out, key, {
      // defineProperty 而不是赋值：键名叫 __proto__ 时，赋值会改掉原型而不是加一个属性。
      value: item !== null && item !== undefined && isSecretKey(key) ? PLACEHOLDER : sanitize(item, secrets, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function sanitizeError(error: Error, secrets: readonly string[], seen: WeakMap<object, unknown>): unknown {
  const out = sanitizeObject(error, secrets, seen) as Record<string, unknown>;
  out.name = error.name;
  out.message = maskText(error.message, secrets);
  out.stack = error.stack === undefined ? null : maskText(error.stack, secrets);
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && !('cause' in out)) out.cause = sanitize(cause, secrets, seen);
  return out;
}

function sanitize(value: unknown, secrets: readonly string[], seen: WeakMap<object, unknown>): unknown {
  if (typeof value === 'string') return maskText(value, secrets);
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? `[${typeof value}]` : value;
  }
  const prior = seen.get(value);
  if (prior !== undefined) return prior;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return value;
  if (value instanceof Error) return sanitizeError(value, secrets, seen);
  if (value instanceof URL) return redactSocketAddress(value.href);
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [key, item] of value) {
      out.set(typeof key === 'string' ? maskText(key, secrets) : sanitize(key, secrets, seen), sanitize(item, secrets, seen));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const item of value) out.add(sanitize(item, secrets, seen));
    return out;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return PLACEHOLDER;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(sanitize(item, secrets, seen));
    return out;
  }
  return sanitizeObject(value, secrets, seen);
}

export interface Redactor {
  /** 返回脱敏后的副本。类实例会变成只含自有数据属性的普通对象。 */
  redact(value: unknown): unknown;
  /** 登记一个新的密钥值，之后它出现在任何位置都会被掩掉。 */
  add(secret: string | Uint8Array): void;
  readonly knownSecretCount: number;
}

export interface RedactorOptions {
  /** 已知的密钥值：交给了提供方的环境变量、访问令牌等。 */
  knownSecrets?: Iterable<string | Uint8Array>;
}

export function createRedactor(options: RedactorOptions = {}): Redactor {
  const secrets = new Set<string>();
  let count = 0;
  const add = (secret: string | Uint8Array): void => {
    for (const variant of variantsOf(secret)) secrets.add(variant);
    count += 1;
  };
  for (const secret of options.knownSecrets ?? []) add(secret);
  return {
    redact: (value) => {
      try {
        return sanitize(value, [...secrets], new WeakMap());
      } catch {
        return PLACEHOLDER;
      }
    },
    add,
    get knownSecretCount() {
      return count;
    },
  };
}
