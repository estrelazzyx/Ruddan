import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MIN_SECRET_LENGTH,
  PLACEHOLDER,
  createRedactor,
  isSecretKey,
  maskKnownSecrets,
  redactSocketAddress,
} from './redact.ts';

// security-allow(hardcoded-secret): 测试用的假值，故意长得不像密钥，不是任何真实密钥
/** 形状上不像密钥的值：只能靠登记之后的精确掩码认出来。 */
const SECRET = 'zz-quite-ordinary-looking-value-0123456789';

test('FR-SEC-03 已登记的密钥出现在任何位置都被掩掉，原对象不被改动', () => {
  const redactor = createRedactor({ knownSecrets: [SECRET] });
  const error = new Error(`request failed for ${SECRET}`);
  const source = {
    env: { NOTE: `sent as ${SECRET}` },
    list: [[SECRET], SECRET],
    nested: { deep: { value: SECRET } },
    error,
  };
  const out = redactor.redact(source) as Record<string, unknown>;
  assert.equal(JSON.stringify(out).includes(SECRET), false);
  assert.equal(redactor.knownSecretCount, 1);
  assert.equal((out.list as unknown[][])[0]?.[0], PLACEHOLDER);
  assert.equal((out.list as unknown[])[1], PLACEHOLDER);
  const errorCopy = out.error as { message: string; stack: string | null };
  assert.equal(errorCopy.message, `request failed for ${PLACEHOLDER}`);
  assert.equal(errorCopy.stack?.includes(SECRET) ?? false, false);
  assert.equal(error.message, `request failed for ${SECRET}`);
});

test('FR-SEC-03 JSON 转义、URL 编码、字节形式的变体也认得出来', () => {
  const quoted = 'ab"cd\\ef-0123456789';
  const asText = (value: unknown) => value as string;
  assert.equal(
    asText(createRedactor({ knownSecrets: [quoted] }).redact(JSON.stringify({ note: quoted }))).includes('0123456789'),
    false,
  );

  const withSlash = 'user/name:pass-0123456789';
  const encoded = encodeURIComponent(withSlash);
  assert.notEqual(encoded, withSlash);
  assert.equal(createRedactor({ knownSecrets: [withSlash] }).redact(`via ${encoded}`), `via ${PLACEHOLDER}`);

  const bytes = new TextEncoder().encode('byte-secret-0123456789');
  const bytesRedactor = createRedactor({ knownSecrets: [bytes] });
  assert.equal(bytesRedactor.redact(Buffer.from(bytes).toString('base64')), PLACEHOLDER);
  assert.equal(bytesRedactor.redact(Buffer.from(bytes).toString('hex')), PLACEHOLDER);
  assert.equal(bytesRedactor.redact('byte-secret-0123456789'), PLACEHOLDER);
});

test('FR-SEC-03 常见形态兜底，不像密钥的东西原样保留', () => {
  const redact = (text: string) => createRedactor().redact(text);
  assert.equal(redact('Authorization: Bearer abcdef1234567890'), 'Authorization: [REDACTED]');
  assert.equal(redact('token=abcdefghijklmnopqrstuvwxyz'), 'token=[REDACTED]');
  assert.equal(redact('{"refresh_token":"abcdefghijklmnopqrstuvwxyz"}'), '{"refresh_token":"[REDACTED]"}'); // security-allow(credentials): 编造的测试值，验证这类键的值会被掩掉
  assert.equal(redact('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz'), 'OPENAI_API_KEY=[REDACTED]');
  assert.equal(redact('cookie: sessionid=abcdefghijklmnopqrstuvwxyz; theme=dark'), 'cookie: [REDACTED]');
  assert.equal(redact('ghp_abcdefghijklmnopqrstuvwxyz0123'), PLACEHOLDER);
  assert.equal(redact('key: ghp_abcdefghijklmnopqrstuvwxyz0123'), 'key: [REDACTED]');
  assert.equal(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'), 'jwt [REDACTED]');
  assert.equal(redact('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'), PLACEHOLDER); // security-allow(credentials): 按字母表编造的测试值，验证这类形态会被掩掉
  const pem = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowQ\n-----END RSA PRIVATE KEY-----\nafter';
  assert.equal(redact(pem), `before\n${PLACEHOLDER}\nafter`);

  assert.equal(
    redact('task-123456789012345678 done, tokens=42, inputTokens: 120, Basic authentication succeeded'),
    'task-123456789012345678 done, tokens=42, inputTokens: 120, Basic authentication succeeded',
  );
});

test('FR-SEC-03 对象里名字说明值是密钥的键，整值掩掉；用量与分页游标不受影响', () => {
  const out = createRedactor().redact({
    ANTHROPIC_API_KEY: 'not-a-recognizable-shape',
    usage: { inputTokens: 120, maxTokens: 4096 },
    nextPageToken: 'cursor-1',
    client_secret: 'whatever',
    password: null,
  }) as Record<string, unknown>;
  assert.equal(JSON.stringify(out).includes('not-a-recognizable-shape'), false);
  assert.equal(JSON.stringify(out).includes('whatever'), false);
  assert.deepEqual(out.usage, { inputTokens: 120, maxTokens: 4096 });
  assert.equal(out.nextPageToken, 'cursor-1');
  assert.equal(out.password, null);
});

test('FR-SEC-03 isSecretKey：认键名，不认用量与游标', () => {
  for (const key of [
    'token',
    'ACCESS_TOKEN',
    'apiKey',
    'ANTHROPIC_API_KEY',
    'client_secret',
    'password',
    'Authorization',
    'Set-Cookie',
    'ghToken',
  ]) {
    assert.equal(isSecretKey(key), true, key);
  }
  for (const key of ['inputTokens', 'max_tokens', 'tokens', 'nextPageToken', 'tokenizer', 'threadId', 'name']) {
    assert.equal(isSecretKey(key), false, key);
  }
});

test('FR-SEC-03 不调用取值器，循环引用不崩，__proto__ 不会改掉原型', () => {
  let invoked = 0;
  const source = {
    get note() {
      invoked += 1;
      return 'should-not-run';
    },
    plain: 'ok',
    get token() {
      invoked += 1;
      return 'should-not-run';
    },
  };
  const out = createRedactor().redact(source) as Record<string, unknown>;
  assert.equal(invoked, 0);
  assert.equal(out.note, '[Getter]');
  assert.equal(out.plain, 'ok');
  // 键名说明值是密钥时，连「这里有个取值器」都不留。
  assert.equal(out.token, PLACEHOLDER);

  const node: Record<string, unknown> = { name: 'a' };
  node.self = node;
  const copy = createRedactor().redact(node) as Record<string, unknown>;
  assert.equal(copy.self, copy);

  const guarded = createRedactor().redact(JSON.parse('{"__proto__":{"polluted":1},"safe":1}')) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(guarded), Object.prototype);
  assert.equal(Object.hasOwn(guarded, '__proto__'), true);
  assert.equal(Object.hasOwn(guarded, 'safe'), true);
  assert.equal(({} as { polluted?: number }).polluted, undefined);
});

test('FR-SEC-03 永不抛错：会抛错的代理、BigInt、Symbol、字节、Map 与 Set', () => {
  const hostile = new Proxy({}, {
    ownKeys() {
      throw new Error('boom');
    },
  });
  const redactor = createRedactor({ knownSecrets: [SECRET] });
  assert.equal(redactor.redact(hostile), PLACEHOLDER);

  const out = redactor.redact({
    big: 10n,
    sym: Symbol('s'),
    bytes: new Uint8Array([1, 2, 3]),
    buffer: new ArrayBuffer(4),
    map: new Map<unknown, unknown>([
      ['k', 'token=abcdefghijklmnopqrstuvwxyz'],
      [SECRET, 1],
    ]),
    set: new Set([SECRET]),
    fn() {
      return 1;
    },
    date: new Date(0),
    nothing: undefined,
  }) as Record<string, unknown>;
  assert.equal(out.big, 10n);
  assert.equal(out.sym, '[symbol]');
  assert.equal(out.bytes, PLACEHOLDER);
  assert.equal(out.buffer, PLACEHOLDER);
  assert.equal(typeof out.fn, 'string');
  assert.deepEqual(out.date, new Date(0));
  assert.equal(out.nothing, undefined);
  assert.deepEqual(
    [...(out.map as Map<unknown, unknown>)] as unknown,
    [['k', 'token=[REDACTED]'], [PLACEHOLDER, 1]] as unknown,
  );
  assert.deepEqual([...(out.set as Set<unknown>)] as unknown, [PLACEHOLDER] as unknown);
});

test('FR-SEC-03 FR-RMT-07 套接字地址去掉用户信息、查询串与片段', () => {
  assert.equal(redactSocketAddress('ws://127.0.0.1:47100/rpc?ticket=abc'), 'ws://127.0.0.1:47100/rpc?[REDACTED]');
  assert.equal(redactSocketAddress('wss://example.com/rpc'), 'wss://example.com/rpc');
  assert.equal(
    redactSocketAddress('https://user:pass@example.com/a/b?x=1#t'),
    'https://[REDACTED]@example.com/a/b?[REDACTED]',
  );
  assert.equal(redactSocketAddress('example.com:47100/rpc?ticket=abc'), 'example.com:47100/rpc?[REDACTED]');
  assert.equal(redactSocketAddress('user@host:22/path#x'), '[REDACTED]@host:22/path?[REDACTED]');
  // 嵌在句子里的地址也一样处理。
  assert.equal(
    createRedactor().redact('connect ECONNREFUSED ws://10.0.0.2:47100/rpc?ticket=secret-ticket-123'),
    'connect ECONNREFUSED ws://10.0.0.2:47100/rpc?[REDACTED]',
  );
});

test('FR-SEC-03 太短的密钥登记时直接拒绝', () => {
  assert.equal(MIN_SECRET_LENGTH, 8);
  assert.throws(() => createRedactor({ knownSecrets: ['short'] }), TypeError);
  assert.throws(() => maskKnownSecrets('text', ['1234567']), TypeError);
  const redactor = createRedactor();
  assert.throws(() => redactor.add(new Uint8Array(4)), TypeError);
  assert.equal(maskKnownSecrets(`a ${SECRET} b`, [SECRET]), `a ${PLACEHOLDER} b`);
});
