import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSnapshotCache } from './cache.ts';

interface Item {
  id: string;
  v: number;
  title: string;
}

const item = (id: string, v: number, title = `${id}@${v}`): Item => ({ id, v, title });
const newCache = () => createSnapshotCache<Item>({ keyOf: (entry) => entry.id, versionOf: (entry) => entry.v });

describe('带版本的快照缓存：可读，但不覆盖更新的数据（FR-RMT-16）', () => {
  it('版本更旧的数据不覆盖版本更新的', () => {
    const cache = newCache();
    cache.putAll([item('a', 5, '新')]);
    cache.putAll([item('a', 3, '旧')]);
    assert.equal(cache.get('a')?.title, '新');
    // 版本相同可以覆盖（同一条数据的新副本）。
    cache.putAll([item('a', 5, '同版本的新副本')]);
    assert.equal(cache.get('a')?.title, '同版本的新副本');
  });

  it('replace：是一份完整列表，不在其中的项删掉', () => {
    const cache = newCache();
    cache.putAll([item('a', 1), item('b', 1)]);
    cache.putAll([item('a', 2), item('c', 1)], 'replace');
    assert.deepEqual(cache.all().map((entry) => entry.id).sort(), ['a', 'c']);
    assert.equal(cache.get('a')?.v, 2);
  });

  it('merge：只更新给到的项，别的保留', () => {
    const cache = newCache();
    cache.putAll([item('a', 1), item('b', 1)]);
    cache.putAll([item('b', 4)]);
    assert.deepEqual(cache.all().map((entry) => entry.id).sort(), ['a', 'b']);
    assert.equal(cache.get('b')?.v, 4);
  });

  it('同一批里同一个键出现多次，取版本新的', () => {
    const cache = newCache();
    cache.putAll([item('a', 1, '旧'), item('a', 9, '新'), item('a', 4, '中间')]);
    assert.equal(cache.get('a')?.title, '新');
    assert.equal(cache.size(), 1);
  });

  it('删除与清空', () => {
    const cache = newCache();
    cache.putAll([item('a', 1), item('b', 1)]);
    cache.delete('a');
    assert.deepEqual(cache.all().map((entry) => entry.id), ['b']);
    cache.clear();
    assert.equal(cache.size(), 0);
    assert.equal(cache.get('b'), undefined);
  });
});
