import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { utf8 } from './bytes.ts';
import { MAX_PAYLOAD_BYTES } from './encryption.ts';
import { createWebPushSender, outcomeFor, parseEndpoint, type SenderOptions } from './send.ts';
import type { PushSubscription, SendOutcome } from './types.ts';
import { WebPushError } from './types.ts';
import { MAILTO, claimsOf, createBrowserKeys, createFakePushService, decryptAsBrowser, subscription, type BrowserKeys } from './testing.ts';
import { generateVapidKeyPair } from './vapid.ts';

const NOW = Date.UTC(2026, 11, 12, 4, 0, 0);

async function setup(options: Partial<Pick<SenderOptions, 'ttlSeconds' | 'timeoutMs' | 'subject'>> = {}) {
  const vapid = generateVapidKeyPair();
  const service = createFakePushService();
  const browser = await createBrowserKeys();
  const sender = createWebPushSender({ vapid, subject: MAILTO, fetch: service.fetch, now: () => NOW, ...options });
  return { vapid, service, browser, sender };
}

async function codeOf(run: () => unknown | Promise<unknown>): Promise<string> {
  try {
    await run();
    return '（没有报错）';
  } catch (error) {
    return error instanceof WebPushError ? `${error.code}：${error.message}` : String(error);
  }
}

describe('向一个订阅发送（RFC 8030）', () => {
  it('请求头：TTL、Urgency、Topic、Content-Encoding、Content-Type、Authorization；请求体是加密过的', async () => {
    const h = await setup();
    const sub = subscription('a', h.browser);
    const outcome = await h.sender.send(sub, utf8('{"title":"修复登录超时"}'), { urgency: 'high', topic: 'approval', ttlSeconds: 60 });
    assert.deepEqual(outcome, { ok: true, status: 201 });

    const request = h.service.request(0);
    assert.equal(request.url, sub.endpoint);
    assert.equal(request.headers['TTL'], '60');
    assert.equal(request.headers['Urgency'], 'high');
    assert.equal(request.headers['Topic'], 'approval');
    assert.equal(request.headers['Content-Encoding'], 'aes128gcm');
    assert.equal(request.headers['Content-Type'], 'application/octet-stream');
    assert.deepEqual(claimsOf(request, h.vapid), { aud: 'https://push.example.com', exp: NOW / 1000 + 4 * 3600, sub: MAILTO });
    // 只有浏览器能解开。
    const plaintext = await decryptAsBrowser(request.body, h.browser);
    assert.equal(Buffer.from(plaintext.subarray(0, -1)).toString('utf8'), '{"title":"修复登录超时"}');
  });

  it('默认值：保留 24 小时、普通紧急程度、不带 Topic', async () => {
    const h = await setup();
    await h.sender.send(subscription('a', h.browser), utf8('x'));
    const headers = h.service.request(0).headers;
    assert.equal(headers['TTL'], '86400');
    assert.equal(headers['Urgency'], 'normal');
    assert.equal('Topic' in headers, false);
  });

  it('浏览器登记订阅时要给的 applicationServerKey 就是 VAPID 公钥', async () => {
    const h = await setup();
    assert.equal(h.sender.applicationServerKey(), h.vapid.publicKey);
  });
});

describe('把推送服务的回答翻译成明确的结果', () => {
  it('2xx 成功；404 与 410 表示订阅失效；429 带上多久之后再试；400、401、403、413 是被拒绝；其余是推送服务不可用', () => {
    assert.deepEqual(outcomeFor(201, null, NOW), { ok: true, status: 201 });
    assert.deepEqual(outcomeFor(200, null, NOW), { ok: true, status: 200 });
    assert.deepEqual(outcomeFor(404, null, NOW), { ok: false, reason: 'gone', status: 404 });
    assert.deepEqual(outcomeFor(410, null, NOW), { ok: false, reason: 'gone', status: 410 });
    assert.deepEqual(outcomeFor(429, '120', NOW), { ok: false, reason: 'rate_limited', status: 429, retryAfterMs: 120_000 });
    assert.deepEqual(outcomeFor(429, null, NOW), { ok: false, reason: 'rate_limited', status: 429, retryAfterMs: null });
    assert.deepEqual(outcomeFor(429, '看不懂', NOW), { ok: false, reason: 'rate_limited', status: 429, retryAfterMs: null });
    // Retry-After 也可以是一个 HTTP 日期。
    assert.deepEqual(outcomeFor(429, new Date(NOW + 30_000).toUTCString(), NOW), {
      ok: false,
      reason: 'rate_limited',
      status: 429,
      retryAfterMs: 30_000,
    });
    for (const status of [400, 401, 403, 413]) {
      assert.deepEqual(outcomeFor(status, null, NOW), { ok: false, reason: 'rejected', status });
    }
    for (const status of [500, 502, 503]) {
      assert.deepEqual(outcomeFor(status, null, NOW), { ok: false, reason: 'unavailable', status });
    }
  });

  it('真的走一遍假的推送服务', async () => {
    const h = await setup();
    const answers = [201, 404, 410, 429, 403, 503];
    h.service.respond((_request, index) => ({ status: answers[index] ?? 500, retryAfter: index === 3 ? '10' : undefined }));
    const outcomes: SendOutcome[] = [];
    for (let index = 0; index < answers.length; index += 1) {
      outcomes.push(await h.sender.send(subscription(`s${index}`, h.browser), utf8('x')));
    }
    assert.deepEqual(outcomes.map((outcome) => (outcome.ok ? `ok ${outcome.status}` : outcome.reason)), [
      'ok 201',
      'gone',
      'gone',
      'rate_limited',
      'rejected',
      'unavailable',
    ]);
    assert.deepEqual(outcomes[3], { ok: false, reason: 'rate_limited', status: 429, retryAfterMs: 10_000 });
  });
});

describe('联系不上', () => {
  it('对方一直不回应：到时间算 network，不一直等', async () => {
    const h = await setup({ timeoutMs: 20 });
    h.service.respond(() => 'hang');
    const started = Date.now();
    const outcome = await h.sender.send(subscription('a', h.browser), utf8('x'));
    assert.deepEqual(outcome, { ok: false, reason: 'network' });
    assert.ok(Date.now() - started < 2_000);
  });

  it('对方抛错也算 network，而且不带出对方错误里的地址', async () => {
    const vapid = generateVapidKeyPair();
    const browser = await createBrowserKeys();
    const sub = subscription('a', browser);
    const sender = createWebPushSender({
      vapid,
      subject: MAILTO,
      fetch: async () => {
        throw new Error(`连不上 ${sub.endpoint}`);
      },
    });
    const outcome = await sender.send(sub, utf8('x'));
    assert.deepEqual(outcome, { ok: false, reason: 'network' });
  });
});

describe('这个订阅本身有问题', () => {
  it('endpoint 必须是 https（回环地址除外）、不能带用户名密码；密钥要合法；内容不能太大', async () => {
    const h = await setup();
    const good = subscription('a', h.browser);
    const cases: Array<[PushSubscription, RegExp]> = [
      // security-allow(plain-http): 反例：断言明文的推送 endpoint 会被拒收，不会往它发请求
      [{ ...good, endpoint: 'http://push.example.com/subscribe/a' }, /https/],
      [{ ...good, endpoint: 'ftp://push.example.com/a' }, /https/],
      [{ ...good, endpoint: '不是一个地址' }, /合法的地址/],
      [{ ...good, endpoint: 'https://user:pass@push.example.com/a' }, /用户名或密码/],
      [{ ...good, keys: { p256dh: 'AAAA', auth: good.keys.auth } }, /65 字节/],
      [{ ...good, keys: { p256dh: good.keys.p256dh, auth: 'AAAA' } }, /16 字节/],
    ];
    for (const [sub, expected] of cases) {
      const outcome = await h.sender.send(sub, utf8('x'));
      assert.equal(outcome.ok, false);
      assert.ok(!outcome.ok && outcome.reason === 'invalid', `应当是 invalid：${JSON.stringify(outcome)}`);
      if (!outcome.ok && outcome.reason === 'invalid') assert.match(outcome.detail, expected);
    }
    const tooLarge = await h.sender.send(good, new Uint8Array(MAX_PAYLOAD_BYTES + 1));
    assert.ok(!tooLarge.ok && tooLarge.reason === 'invalid');
    if (!tooLarge.ok && tooLarge.reason === 'invalid') assert.match(tooLarge.detail, /太大/);
    // 这些都没有发出请求。
    assert.equal(h.service.requests.length, 0);
  });

  it('错误的 detail 里不含 endpoint、密钥', async () => {
    const h = await setup();
    // security-allow(plain-http): 反例：这个明文的 endpoint 会被拒收，断言的是拒收时的错误里不带出它
    const bad = { ...subscription('secret-id', h.browser), endpoint: 'http://push.example.com/private/secret-token' };
    const outcome = await h.sender.send(bad, utf8('x'));
    const text = JSON.stringify(outcome);
    assert.equal(text.includes('secret-token'), false);
    assert.equal(text.includes(bad.keys.p256dh), false);
    assert.equal(text.includes(bad.keys.auth), false);
  });

  it('本机回环地址上允许 http：给本机调试用的假推送服务', async () => {
    const h = await setup();
    const outcome = await h.sender.send(subscription('a', h.browser, 'http://127.0.0.1:8080'), utf8('x'));
    assert.deepEqual(outcome, { ok: true, status: 201 });
    assert.equal(h.service.request(0).url, 'http://127.0.0.1:8080/subscribe/a');
    assert.equal(parseEndpoint('http://localhost:3000/x'), 'http://localhost:3000/x');
  });

  it('不认识的紧急程度、不合规的 Topic 也算 invalid', async () => {
    const h = await setup();
    const sub = subscription('a', h.browser);
    // @ts-expect-error 故意传一个不存在的值：运行时也要挡住。
    assert.deepEqual(await h.sender.send(sub, utf8('x'), { urgency: '马上' }), { ok: false, reason: 'invalid', detail: '不认识的紧急程度：马上' });
    assert.deepEqual(await h.sender.send(sub, utf8('x'), { topic: '有空格 的主题' }), {
      ok: false,
      reason: 'invalid',
      detail: 'Topic 必须是 1 到 32 个字母、数字、连字符或下划线',
    });
    assert.equal(h.service.requests.length, 0);
  });
});

describe('自己的配置', () => {
  it('VAPID 密钥不配套：创建发送器时就报错，不要等到发的时候', async () => {
    const browser: BrowserKeys = await createBrowserKeys();
    const a = generateVapidKeyPair();
    const b = generateVapidKeyPair();
    const code = await codeOf(() =>
      createWebPushSender({ vapid: { publicKey: a.publicKey, privateKey: b.privateKey }, subject: MAILTO }),
    );
    assert.match(code, /invalid_vapid/);
  });
});
