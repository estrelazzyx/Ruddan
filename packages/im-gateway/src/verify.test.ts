import assert from 'node:assert/strict';
import { createCipheriv, createHash, generateKeyPairSync, sign as signEd25519 } from 'node:crypto';
import { test } from 'node:test';
import {
  signDingTalk,
  signSlack,
  verifyDiscord,
  verifyDingTalk,
  verifyFeishu,
  verifyInbound,
  verifySlack,
  verifyTelegram,
  verifyWecom,
} from './verify.ts';
import type { InboundRequest, VerifyResult } from './verify.ts';

// ⚠ 下面的向量都是本地生成的：只能证明编解码自洽，不能证明与真实平台兼容。
const NOW = 1_700_000_000_000;
const NOW_S = Math.floor(NOW / 1000);
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const BODY = bytes('{"ok":1}');
// 32 字节的固定密钥，写成 43 位 base64。
const KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64').slice(0, 43);
const OTHER_KEY = Buffer.from('ffffffffffffffffffffffffffffffff').toString('base64').slice(0, 43);

function req(headers: Record<string, string>, body: Uint8Array = BODY, query?: Record<string, string>): InboundRequest {
  return query === undefined ? { headers, body } : { headers, body, query };
}

function outcome(result: VerifyResult): string {
  return result.ok ? 'ok' : result.reason;
}

test('FR-ORG-07 Slack：签名对、错、过期（HMAC-SHA256）', () => {
  const ts = String(NOW_S);
  const ok = req({ 'x-slack-request-timestamp': ts, 'x-slack-signature': signSlack('whsec', ts, BODY) });
  assert.deepEqual(verifySlack('whsec', ok, { now: NOW }), { ok: true, payload: '{"ok":1}' });
  // 请求头不分大小写。
  const mixed = req({ 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': signSlack('whsec', ts, BODY) });
  assert.equal(verifySlack('whsec', mixed, { now: NOW }).ok, true);
  // 别的密钥签的、内容被改过的。
  assert.equal(outcome(verifySlack('other', ok, { now: NOW })), 'bad-signature');
  assert.equal(outcome(verifySlack('whsec', req(ok.headers, bytes('{"ok":2}')), { now: NOW })), 'bad-signature');
  // 过期与边界。
  const stale = String(NOW_S - 301);
  const staleRequest = req({ 'x-slack-request-timestamp': stale, 'x-slack-signature': signSlack('whsec', stale, BODY) });
  assert.equal(outcome(verifySlack('whsec', staleRequest, { now: NOW })), 'stale-timestamp');
  const edge = String(NOW_S - 300);
  const edgeRequest = req({ 'x-slack-request-timestamp': edge, 'x-slack-signature': signSlack('whsec', edge, BODY) });
  assert.equal(verifySlack('whsec', edgeRequest, { now: NOW }).ok, true);
  assert.equal(outcome(verifySlack('whsec', req({}, BODY), { now: NOW })), 'malformed');
});

test('FR-ORG-07 Discord：Ed25519 验签', () => {
  const pair = generateKeyPairSync('ed25519');
  const intruder = generateKeyPairSync('ed25519');
  // SPKI 导出的 DER 里最后 32 字节就是裸公钥。
  const publicHex = Buffer.from(pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)).toString('hex');
  const request = (body: Uint8Array = BODY, at = NOW_S, key = pair.privateKey): InboundRequest => {
    const timestamp = String(at);
    const signature = signEd25519(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), body]), key).toString('hex');
    return req({ 'x-signature-timestamp': timestamp, 'x-signature-ed25519': signature }, body);
  };
  assert.deepEqual(verifyDiscord(publicHex, request(), { now: NOW }), { ok: true, payload: '{"ok":1}' });
  // 别人的私钥签的；签好之后内容被改过。
  assert.equal(outcome(verifyDiscord(publicHex, request(BODY, NOW_S, intruder.privateKey), { now: NOW })), 'bad-signature');
  assert.equal(outcome(verifyDiscord(publicHex, { ...request(), body: bytes('{"ok":2}') }, { now: NOW })), 'bad-signature');
  assert.equal(outcome(verifyDiscord(publicHex, { ...request(), headers: { ...request().headers, 'x-signature-timestamp': String(NOW_S + 1) } }, { now: NOW })), 'bad-signature');
  assert.equal(outcome(verifyDiscord(publicHex, request(BODY, NOW_S - 301), { now: NOW })), 'stale-timestamp');
  assert.equal(outcome(verifyDiscord(publicHex, req({ 'x-signature-timestamp': String(NOW_S), 'x-signature-ed25519': 'zz' }, BODY), { now: NOW })), 'bad-signature');
  assert.equal(outcome(verifyDiscord('nothex', request(), { now: NOW })), 'unconfigured');
});

test('FR-ORG-07 Telegram：secret token', () => {
  assert.equal(verifyTelegram('tok-1', req({ 'x-telegram-bot-api-secret-token': 'tok-1' })).ok, true);
  assert.equal(outcome(verifyTelegram('tok-1', req({ 'x-telegram-bot-api-secret-token': 'tok-2' }))), 'bad-signature');
  assert.equal(outcome(verifyTelegram('tok-1', req({}))), 'bad-signature');
});

function feishuEncrypt(keyText: string, plain: string): string {
  const key = createHash('sha256').update(keyText).digest();
  const iv = Buffer.alloc(16, 9);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]).toString('base64');
}

function feishuRequest(body: Uint8Array, at = NOW_S, nonce = 'n1', key: string = KEY): InboundRequest {
  const signature = createHash('sha256').update(`${at}${nonce}${key}`, 'utf8').update(body).digest('hex');
  return req({ 'x-lark-request-timestamp': String(at), 'x-lark-request-nonce': nonce, 'x-lark-signature': signature }, body);
}

test('FR-ORG-07 飞书：加密回调（SHA-256 签名 + AES-256-CBC）与明文回调', () => {
  const config = { platform: 'feishu' as const, secret: KEY };
  const event = '{"schema":"2.0","header":{"event_type":"im.message.receive_v1"},"event":{"message":{}}}';
  const body = bytes(JSON.stringify({ encrypt: feishuEncrypt(KEY, event) }));
  assert.deepEqual(verifyFeishu(config, feishuRequest(body), { now: NOW }), { ok: true, payload: event });
  assert.equal(
    outcome(verifyFeishu(config, req({ ...feishuRequest(body).headers, 'x-lark-signature': 'ab'.repeat(32) }, body), { now: NOW })),
    'bad-signature',
  );
  assert.equal(outcome(verifyFeishu(config, feishuRequest(body, NOW_S - 301), { now: NOW })), 'stale-timestamp');
  assert.equal(outcome(verifyFeishu(config, req({}, bytes('not json')), { now: NOW })), 'malformed');
  assert.equal(outcome(verifyFeishu(config, req({}, bytes('{"no_encrypt":1}')), { now: NOW })), 'malformed');
  // 没有任何配置：不悄悄放行。
  assert.equal(outcome(verifyFeishu({ platform: 'feishu' }, feishuRequest(body), { now: NOW })), 'unconfigured');

  const plain = bytes(JSON.stringify({ token: 'vt-1', type: 'message' }));
  assert.equal(verifyFeishu({ platform: 'feishu', token: 'vt-1' }, req({}, plain), { now: NOW }).ok, true);
  assert.equal(outcome(verifyFeishu({ platform: 'feishu', token: 'vt-2' }, req({}, plain), { now: NOW })), 'bad-signature');
});

test('FR-ORG-07 钉钉低层函数兼容早期查询参数，优先采用 HTTP 回调的请求头', () => {
  const ts = String(NOW);
  const ok = req({}, BODY, { timestamp: ts, sign: signDingTalk('sec', ts) });
  assert.deepEqual(verifyDingTalk('sec', ok, { now: NOW }), { ok: true, payload: '{"ok":1}' });
  assert.equal(verifyDingTalk('sec', req({ timestamp: ts, sign: signDingTalk('sec', ts) }, BODY), { now: NOW }).ok, true);
  assert.equal(outcome(verifyDingTalk('other', ok, { now: NOW })), 'bad-signature');
  const edge = String(NOW - 3_600_000);
  assert.equal(verifyDingTalk('sec', req({}, BODY, { timestamp: edge, sign: signDingTalk('sec', edge) }), { now: NOW }).ok, true);
  const stale = String(NOW - 3_600_001);
  assert.equal(outcome(verifyDingTalk('sec', req({}, BODY, { timestamp: stale, sign: signDingTalk('sec', stale) }), { now: NOW })), 'stale-timestamp');
  assert.equal(outcome(verifyDingTalk('sec', req({}, BODY, { sign: signDingTalk('sec', ts) }), { now: NOW })), 'malformed');
});

const base64Key = (keyText: string): Buffer => Buffer.from(`${keyText}=`, 'base64');

function wecomEncrypt(key: Buffer, message: string): string {
  const text = bytes(message);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(text.byteLength, 0);
  const plain = Buffer.concat([Buffer.alloc(16, 7), length, text, bytes('ww-app')]);
  // 32 字节一组的 PKCS#7 填充。
  const pad = 32 - (plain.byteLength % 32);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final()]).toString('base64');
}

function wecomRequest(encrypt: string, token = 'tok'): InboundRequest {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = 'n';
  // security-allow(weak-hash): 企业微信规定的 SHA-1 签名，测试里照算一遍用来比对
  const signature = createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join(''), 'utf8').digest('hex');
  return req({ 'content-type': 'application/json' }, bytes(JSON.stringify({ encrypt })), { timestamp, nonce, msg_signature: signature });
}

test('FR-ORG-07 企业微信：SHA-1 签名 + AES-256-CBC（32 字节填充）', () => {
  const config = { platform: 'wecom' as const, token: 'tok', encodingAesKey: KEY };
  const message = '{"msgtype":"text","text":{"content":"marina run 测试"},"from":{"userid":"zhangsan"}}';
  const ok = wecomRequest(wecomEncrypt(base64Key(KEY), message));
  assert.deepEqual(verifyWecom(config, ok), { ok: true, payload: message });
  // token 不一样，签名就对不上。
  assert.equal(outcome(verifyWecom(config, wecomRequest(wecomEncrypt(base64Key(KEY), message), 'other'))), 'bad-signature');
  assert.equal(outcome(verifyWecom(config, req({}, bytes('{"no_encrypt":1}'), {}))), 'malformed');
  assert.equal(outcome(verifyWecom({ platform: 'wecom' }, ok)), 'unconfigured');

  // 初次配置也要校验签名和时间。不能仅凭 echostr 回显任意密文。
  const echoRequest = (value: string) => req({}, new Uint8Array(0), { ...wecomRequest(value).query, echostr: value });
  const echostr = wecomEncrypt(base64Key(KEY), 'echo-9527');
  assert.deepEqual(verifyInbound(config, echoRequest(echostr)), { ok: true, payload: 'echo-9527' });
  assert.equal(outcome(verifyInbound(config, req({}, new Uint8Array(0), { echostr }))), 'malformed');
  assert.equal(outcome(verifyInbound(config, echoRequest(echostr), { now: Date.now() + 301_000 })), 'stale-timestamp');
  assert.equal(outcome(verifyInbound(config, echoRequest('not base64 !!'))), 'decrypt-failed');
  assert.equal(outcome(verifyInbound({ platform: 'wecom' }, req({}, new Uint8Array(0), { echostr }))), 'unconfigured');
  // 密钥也可以直接写成 32 个字符（按 UTF-8 取字节）。
  const rawKey = 'k'.repeat(32);
  const rawEcho = wecomEncrypt(Buffer.from(rawKey, 'utf8'), 'raw-key-echo');
  assert.deepEqual(
    verifyInbound({ ...config, encodingAesKey: rawKey }, echoRequest(rawEcho)),
    { ok: true, payload: 'raw-key-echo' },
  );
  assert.equal(outcome(verifyInbound({ ...config, encodingAesKey: 'too-short' }, echoRequest(echostr))), 'decrypt-failed');
});

test('FR-ORG-07 没有配置密钥的平台一律 unconfigured，不放行', () => {
  const cases = ['slack', 'discord', 'telegram', 'feishu', 'dingtalk', 'wecom'] as const;
  for (const platform of cases) {
    assert.equal(outcome(verifyInbound({ platform }, req({}, BODY))), 'unconfigured', platform);
  }
});
