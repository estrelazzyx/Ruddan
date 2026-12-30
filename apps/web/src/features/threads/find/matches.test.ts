import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occurrences, moveMatch } from './matches.ts';

test('对话内查找按字面值匹配，相同表达式和换行均不当作正则执行', () => {
  assert.deepEqual(occurrences('const x = [1.2]+(c)? a [1.2]+(C)?', '[1.2]+(c)?'), [10, 23]);
  assert.deepEqual(occurrences('a\\b b a\\b','a\\b'), [0,6]);
  assert.deepEqual(occurrences('x\ny\nx\ny','x\ny'), [0,4]);
  assert.deepEqual(occurrences('重复重复重复','重复'), [0,2,4]);
  assert.deepEqual(occurrences('abc',''), []);
});

test('返回原始 UTF-16 偏移，混排 emoji 和大小写不使选区跑偏', () => {
  const word = 'aBc';
  const source = 'İ🍊Abc-ABC-abc';
  const locations = occurrences(source, word);
  assert.deepEqual(locations, [3,7,11]);
  assert.deepEqual(locations.map(i => source.slice(i,i + word.length)), ['Abc', 'ABC', 'abc']);
});

test('查找的下一处和上一处能循环，没有结果时不误选', () => {
  assert.equal(moveMatch(0,-1,1),-1);
  assert.equal(moveMatch(1,0,-1),0);
  assert.equal(moveMatch(3,0,-1),2);
  assert.equal(moveMatch(3,2,1),0);
});
