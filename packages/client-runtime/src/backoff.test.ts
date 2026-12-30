import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBackoff } from './backoff.ts';

describe('退避：封顶的指数退避加抖动（FR-RMT-16）', () => {
  it('连续失败很多次，间隔也不会超过上限', () => {
    const backoff = createBackoff({ baseMs: 500, capMs: 30_000, random: () => 0.999 });
    const delays = Array.from({ length: 30 }, () => backoff.next());
    assert.equal(Math.max(...delays) <= 30_000, true);
    // 上限按 500、1000、2000、4000、8000、16000、30000 增长，之后不再变。
    assert.deepEqual(delays.slice(0, 8), [499, 999, 1998, 3996, 7992, 15984, 29970, 29970]);
    assert.equal(backoff.attempts(), 30);
  });

  it('带抖动：同一个失败次数，不同的随机数得到不同的间隔，都落在 [0, 上限) 内', () => {
    for (const random of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const backoff = createBackoff({ baseMs: 1000, capMs: 4000, random: () => random });
      assert.equal(backoff.next(), Math.floor(random * 1000));
      assert.equal(backoff.next(), Math.floor(random * 2000));
      backoff.next();
      assert.equal(backoff.next(), Math.floor(random * 4000));
    }
  });

  it('reset 之后从最初的上限重新开始', () => {
    const backoff = createBackoff({ baseMs: 1000, capMs: 8000, random: () => 0.5 });
    assert.deepEqual([1, 2, 3, 4].map(() => backoff.next()), [500, 1000, 2000, 4000]);
    backoff.reset();
    assert.equal(backoff.attempts(), 0);
    assert.equal(backoff.next(), 500);
  });

  it('默认配置下取一万次，都在 0 到 30 秒之间', () => {
    const backoff = createBackoff();
    let largest = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const delay = backoff.next();
      assert.equal(Number.isInteger(delay) && delay >= 0, true);
      largest = Math.max(largest, delay);
    }
    assert.equal(largest <= 30_000, true);
  });
});
