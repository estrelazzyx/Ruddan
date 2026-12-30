import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { utf8 } from './bytes.ts';
import { DEFAULT_RECORD_SIZE, MAX_PAYLOAD_BYTES, encryptPayload } from './encryption.ts';
import { generateKeyPair, keyPairFromPrivateKey } from './p256.ts';
import { WebPushError } from './types.ts';
import { createBrowserKeys, decryptAsBrowser, recordSizeOf } from './testing.ts';

async function codeOf(run: () => unknown): Promise<string> {
  try {
    run();
    return '（没有报错）';
  } catch (error) {
    return error instanceof WebPushError ? error.code : String(error);
  }
}

describe('消息加密（RFC 8291）', () => {
  it('浏览器那一侧能解开：中文与表情原样到达，末尾是填充分隔符 0x02', async () => {
    const browser = await createBrowserKeys();
    const text = '{"title":"修复登录超时","body":"需要你审批 😀"}';
    const encrypted = encryptPayload(utf8(text), browser.keys, { serverKeys: generateKeyPair() });
    const plaintext = await decryptAsBrowser(encrypted.body, browser);
    assert.equal(plaintext[plaintext.length - 1], 0x02);
    assert.equal(Buffer.from(plaintext.subarray(0, plaintext.length - 1)).toString('utf8'), text);
  });

  it('空内容也能加密；解开后只剩分隔符', async () => {
    const browser = await createBrowserKeys();
    const encrypted = encryptPayload(new Uint8Array(0), browser.keys);
    const plaintext = await decryptAsBrowser(encrypted.body, browser);
    assert.equal(plaintext.length, 1);
  });

  it('请求体的布局：盐 16 字节、记录大小、密钥标识的长度 65、服务端公钥，然后是密文与标签', async () => {
    const browser = await createBrowserKeys();
    const serverKeys = generateKeyPair();
    const salt = new Uint8Array(randomBytes(16));
    const payload = utf8('你好');
    const encrypted = encryptPayload(payload, browser.keys, { serverKeys, salt });
    assert.equal(encrypted.contentEncoding, 'aes128gcm');
    assert.equal(recordSizeOf(encrypted.body), DEFAULT_RECORD_SIZE);
    assert.deepEqual([...encrypted.body.subarray(0, 16)], [...salt]);
    assert.equal(encrypted.body[20], 65);
    assert.equal(Buffer.from(encrypted.body.subarray(21, 86)).toString('base64url'), serverKeys.publicKey);
    // 密文 = 内容 + 分隔符 + 16 字节认证标签。
    assert.equal(encrypted.bytes, 21 + 65 + payload.byteLength + 1 + 16);
  });

  it('同一条内容加密两次，密文不同（每次一个新的盐）', async () => {
    const browser = await createBrowserKeys();
    const serverKeys = generateKeyPair();
    const payload = utf8('同一条内容');
    const first = encryptPayload(payload, browser.keys, { serverKeys });
    const second = encryptPayload(payload, browser.keys, { serverKeys });
    assert.notEqual(Buffer.from(first.body).toString('hex'), Buffer.from(second.body).toString('hex'));
    assert.equal(Buffer.from((await decryptAsBrowser(second.body, browser)).subarray(0, -1)).toString('utf8'), '同一条内容');
  });

  it('换一个浏览器、或者 auth 不对，就解不开', async () => {
    const alice = await createBrowserKeys();
    const bob = await createBrowserKeys();
    const encrypted = encryptPayload(utf8('只给爱丽丝'), alice.keys, { serverKeys: generateKeyPair() });
    await assert.rejects(decryptAsBrowser(encrypted.body, bob));
    const wrongAuth = { ...alice, authBytes: new Uint8Array(randomBytes(16)) };
    await assert.rejects(decryptAsBrowser(encrypted.body, wrongAuth));
  });

  it('密钥不合法时报明确的错误，错误信息里不含任何密钥', async () => {
    const browser = await createBrowserKeys();
    const payload = utf8('x');
    assert.equal(
      await codeOf(() => encryptPayload(payload, { p256dh: Buffer.from(randomBytes(64)).toString('base64url'), auth: browser.keys.auth })),
      'invalid_keys',
    );
    assert.equal(
      await codeOf(() => encryptPayload(payload, { p256dh: '不是base64!', auth: browser.keys.auth })),
      'invalid_keys',
    );
    assert.equal(
      await codeOf(() => encryptPayload(payload, { p256dh: browser.keys.p256dh, auth: Buffer.from(randomBytes(8)).toString('base64url') })),
      'invalid_keys',
    );
    // 长度对，但不是曲线上的点。
    const notOnCurve = Buffer.concat([Buffer.from([0x04]), Buffer.from(randomBytes(64))]).toString('base64url');
    assert.equal(await codeOf(() => encryptPayload(payload, { p256dh: notOnCurve, auth: browser.keys.auth })), 'invalid_keys');
    assert.equal(
      await codeOf(() => encryptPayload(payload, browser.keys, { serverKeys: { publicKey: '', privateKey: 'AAAA' } })),
      'invalid_vapid',
    );
    try {
      encryptPayload(payload, { p256dh: notOnCurve, auth: browser.keys.auth });
    } catch (error) {
      assert.ok(error instanceof WebPushError);
      assert.equal(error.message.includes(notOnCurve), false);
      assert.equal(error.message.includes(browser.keys.auth), false);
    }
  });

  it('大小上限：刚好上限可以，多一个字节就不行', async () => {
    const browser = await createBrowserKeys();
    assert.equal(MAX_PAYLOAD_BYTES, 4078);
    const biggest = new Uint8Array(MAX_PAYLOAD_BYTES).fill(0x61);
    const encrypted = encryptPayload(biggest, browser.keys);
    assert.equal(recordSizeOf(encrypted.body), DEFAULT_RECORD_SIZE);
    const plaintext = await decryptAsBrowser(encrypted.body, browser);
    assert.equal(plaintext.length, MAX_PAYLOAD_BYTES + 1);
    assert.equal(await codeOf(() => encryptPayload(new Uint8Array(MAX_PAYLOAD_BYTES + 1), browser.keys)), 'payload_too_large');
  });

  it('可以指定更小的记录大小；上限随之变小', async () => {
    const browser = await createBrowserKeys();
    const encrypted = encryptPayload(utf8('小记录'), browser.keys, { recordSize: 64 });
    assert.equal(recordSizeOf(encrypted.body), 64);
    assert.equal(Buffer.from((await decryptAsBrowser(encrypted.body, browser)).subarray(0, -1)).toString('utf8'), '小记录');
    // 记录大小 64 时上限是 64 - 18 = 46 字节。
    assert.equal(await codeOf(() => encryptPayload(new Uint8Array(46), browser.keys, { recordSize: 64 })), '（没有报错）');
    assert.equal(await codeOf(() => encryptPayload(new Uint8Array(47), browser.keys, { recordSize: 64 })), 'payload_too_large');
  });

  it('标准 base64（带 + / =）的密钥也认：有的浏览器实现交上来的就是这种', async () => {
    const browser = await createBrowserKeys();
    const standard = {
      p256dh: Buffer.from(browser.publicRaw).toString('base64'),
      auth: Buffer.from(browser.authBytes).toString('base64'),
    };
    const encrypted = encryptPayload(utf8('标准 base64'), { p256dh: standard.p256dh, auth: standard.auth });
    assert.equal(Buffer.from((await decryptAsBrowser(encrypted.body, browser)).subarray(0, -1)).toString('utf8'), '标准 base64');
  });

  it('从私钥能算回同一对密钥', () => {
    const pair = generateKeyPair();
    assert.deepEqual(keyPairFromPrivateKey(pair.privateKey), pair);
    assert.equal(keyPairFromPrivateKey('AAAA'), null);
    assert.equal(keyPairFromPrivateKey('不是密钥'), null);
  });
});
