import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { constantTimeEqualString, fromBase64url, secretHasher, sha256, toBase64url } from './secrets.ts';

describe('秘密的编码与哈希（FR-SEC-03）', () => {
  it('base64url 编解码往返一致，输出不含填充等号', () => {
    const samples = [
      new Uint8Array(0),
      new Uint8Array([0]),
      new Uint8Array([255, 254, 253]),
      new Uint8Array(32).fill(7),
    ];
    for (const bytes of samples) {
      const text = toBase64url(bytes);
      assert.equal(text.includes('='), false);
      assert.deepEqual([...(fromBase64url(text) ?? [])], [...bytes]);
    }
  });

  it('不规范的 base64url 被拒绝：字母表以外的字符、填充、冗余的尾随位', () => {
    assert.equal(fromBase64url('a+b/'), null);
    assert.equal(fromBase64url('abc='), null);
    assert.equal(fromBase64url('ab'), null);
    assert.notEqual(fromBase64url('aQ'), null);
  });

  it('哈希稳定，与已知的 SHA-256 测试向量一致', () => {
    assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(secretHasher.hashSecret('abc'), sha256('abc'));
    assert.notEqual(sha256('abc'), 'abc');
  });

  it('常数时间比较', () => {
    assert.equal(constantTimeEqualString('same', 'same'), true);
    assert.equal(constantTimeEqualString('same', 'other'), false);
    assert.equal(constantTimeEqualString('short', 'a-longer-value'), false);
    assert.equal(secretHasher.constantTimeEqual('a', 'a'), true);
  });
});
