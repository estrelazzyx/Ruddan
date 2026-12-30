/**
 * 访客链接的纯逻辑：从地址里读令牌、记进会话存储、把地址里的那一段去掉（FR-RMT-10）。
 * 运行：node --test apps/web/src/lib/（通配写在引号里会被 shell 原样交给 node，由它自己展开）
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { forgetGuestToken, GUEST_TOKEN_KEY, isGuestHash, readGuestToken, scrubbedHash, tokenInHash, type GuestTokenStorage } from './guest-link.ts';

const TOKEN = 'S7Pb4WGKmMAFepMgyh02J6Rso_2bo4gNAbgXyZICw4U';

function memoryStorage(initial: Record<string, string> = {}): GuestTokenStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const throwingStorage = (): GuestTokenStorage => ({
  getItem: () => { throw new Error('SecurityError'); },
  setItem: () => { throw new Error('SecurityError'); },
  removeItem: () => { throw new Error('SecurityError'); },
});

describe('访客链接：地址片段里的令牌', () => {
  it('读得出 #guest=<令牌>，片段里只有它', () => {
    assert.equal(tokenInHash(`#guest=${TOKEN}`), TOKEN);
    assert.equal(tokenInHash(`guest=${TOKEN}`), TOKEN);
  });

  it('不是访客链接、令牌太短或带别的字符时当作没有', () => {
    assert.equal(tokenInHash('#/threads/abc'), null);
    assert.equal(tokenInHash('#pair=ABCDE23456'), null);
    assert.equal(tokenInHash('#guest=short'), null);
    assert.equal(tokenInHash('#guest=has spaces has spaces has spaces'), null);
    assert.equal(tokenInHash('#guest='), null);
    assert.equal(tokenInHash('#guest'), null);
  });

  it('认得出访客链接的两种写法', () => {
    assert.equal(isGuestHash('#guest'), true);
    assert.equal(isGuestHash(`#guest=${TOKEN}`), true);
    assert.equal(isGuestHash('#/inbox'), false);
    assert.equal(isGuestHash('#guesthouse'), false);
  });

  it('去掉地址里的令牌，换成不带令牌的写法；本来就没有时不动', () => {
    assert.equal(scrubbedHash(`#guest=${TOKEN}`), '#guest');
    assert.equal(scrubbedHash('#guest'), null);
    assert.equal(scrubbedHash('#/threads/abc'), null);
  });
});

describe('访客链接：令牌记进这个标签页的会话存储', () => {
  it('地址里有令牌：用它，并记下来', () => {
    const storage = memoryStorage();
    assert.equal(readGuestToken(`#guest=${TOKEN}`, storage), TOKEN);
    assert.equal(storage.data.get(GUEST_TOKEN_KEY), TOKEN);
  });

  it('地址里没有令牌（刷新之后）：从会话存储里取', () => {
    const storage = memoryStorage({ [GUEST_TOKEN_KEY]: TOKEN });
    assert.equal(readGuestToken('#guest', storage), TOKEN);
    assert.equal(readGuestToken('#/inbox', storage), TOKEN, '同一个标签页里换了地址，仍然是访客');
  });

  it('两处都没有就不是访客', () => {
    assert.equal(readGuestToken('#/inbox', memoryStorage()), null);
    assert.equal(readGuestToken('#/inbox', null), null);
    assert.equal(readGuestToken('#/inbox', undefined), null);
  });

  it('会话存储里存坏了的值不认', () => {
    assert.equal(readGuestToken('#guest', memoryStorage({ [GUEST_TOKEN_KEY]: 'too short' })), null);
    assert.equal(readGuestToken('#guest', memoryStorage({ [GUEST_TOKEN_KEY]: '{"token":"x"}' })), null);
  });

  it('会话存储用不了（禁用站点数据、隐私模式）：地址里的令牌照样能用，不抛错', () => {
    assert.equal(readGuestToken(`#guest=${TOKEN}`, throwingStorage()), TOKEN);
    assert.equal(readGuestToken('#guest', throwingStorage()), null);
    assert.doesNotThrow(() => forgetGuestToken(throwingStorage()));
  });

  it('忘掉令牌之后不再是访客', () => {
    const storage = memoryStorage({ [GUEST_TOKEN_KEY]: TOKEN });
    forgetGuestToken(storage);
    assert.equal(readGuestToken('#guest', storage), null);
  });
});
