import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { fromBase64url, toBase64url } from './secrets.ts';
import { createTicketCodec } from './ticket-codec.ts';

const KEY = new Uint8Array(randomBytes(32));
const START = 1_760_000_000_000;

function setup(key: Uint8Array = KEY) {
  let at = START;
  const codec = createTicketCodec({ key, now: () => at });
  return { codec, advance: (ms: number) => { at += ms; } };
}

describe('短时票据编解码（FR-RMT-07）', () => {
  it('能兑回原声明，声明里有签发与过期时间', () => {
    const { codec } = setup();
    const claims = codec.redeem(codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000));
    assert.deepEqual(claims, { jti: 'jti-1', sid: 'session-1', iat: START, exp: START + 60_000 });
  });

  it('同一声明两次签发的票据不同（随机 IV），兑回的声明相同', () => {
    const { codec } = setup();
    const first = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    const second = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    assert.notEqual(first, second);
    assert.deepEqual(codec.redeem(first), codec.redeem(second));
  });

  it('过期之后解不开', () => {
    const { codec, advance } = setup();
    const ticket = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    advance(59_999);
    assert.notEqual(codec.redeem(ticket), null);
    advance(1);
    assert.equal(codec.redeem(ticket), null);
  });

  it('调用方给的过期时间只能更短，不能更长', () => {
    const { codec } = setup();
    const shorter = codec.redeem(codec.issue({ jti: 'a', sid: 's', exp: START + 1_000 }, 60_000));
    assert.equal(shorter?.['exp'], START + 1_000);
    const longer = codec.redeem(codec.issue({ jti: 'b', sid: 's', exp: START + 10 * 24 * 60 * 60_000 }, 60_000));
    assert.equal(longer?.['exp'], START + 60_000);
  });

  it('篡改任何一个字节都解不开', () => {
    const { codec } = setup();
    const ticket = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    const raw: Uint8Array = fromBase64url(ticket) ?? new Uint8Array(0);
    if (raw.length === 0) throw new Error('票据应当是 base64url');
    for (const index of [0, 1, 5, 13, raw.length - 1]) {
      const tampered = Uint8Array.from(raw);
      const byte = tampered[index];
      if (byte === undefined) throw new Error('下标越界');
      tampered[index] = byte ^ 0x01;
      assert.equal(codec.redeem(toBase64url(tampered)), null, `改动第 ${index} 个字节后不应当还能解开`);
    }
  });

  it('换了密钥就解不开；密钥长度不对时报错', () => {
    const { codec } = setup();
    const ticket = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    const other = setup(new Uint8Array(randomBytes(32))).codec;
    assert.equal(other.redeem(ticket), null);
    assert.throws(() => createTicketCodec({ key: new Uint8Array(16) }));
    assert.throws(() => createTicketCodec({ key: '不是 base64url' }));
  });

  it('密钥不出现在票据里', () => {
    const { codec } = setup();
    const ticket = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    assert.equal(ticket.includes(toBase64url(KEY)), false);
    assert.equal(ticket.includes(Buffer.from(KEY).toString('hex')), false);
  });

  it('有效期超过上限或不是正数时拒绝签发', () => {
    const { codec } = setup();
    for (const ttl of [5 * 60_000 + 1, 0, -1, Number.NaN]) {
      assert.throws(() => codec.issue({ jti: 'a' }, ttl), /票据有效期/);
    }
    codec.issue({ jti: 'a' }, 5 * 60_000);
  });

  it('接受 base64url 形式的密钥', () => {
    const { codec } = setup();
    const ticket = codec.issue({ jti: 'jti-1', sid: 'session-1' }, 60_000);
    const fromText = createTicketCodec({ key: toBase64url(KEY), now: () => START }).redeem(ticket);
    assert.equal(fromText?.['jti'], 'jti-1');
  });

  it('不是票据的输入都返回 null', () => {
    const { codec } = setup();
    assert.equal(codec.redeem(''), null);
    assert.equal(codec.redeem('AAAA'), null);
    assert.equal(codec.redeem('含 空格'), null);
    const raw = fromBase64url(codec.issue({ jti: 'a' }, 60_000));
    if (raw === null) throw new Error('票据应当是 base64url');
    raw[0] = 2;
    assert.equal(codec.redeem(toBase64url(raw)), null);
  });
});
