import assert from 'node:assert/strict';
import { it } from 'node:test';
import { checkoutRefs } from './checkout.ts';

it('FR-WS-04 同一列表合并并发 Git 读取，不串用其他项目和分支的结果', async () => {
  const calls: string[][] = [];
  const refs = checkoutRefs(async (root, args) => {
    calls.push([root, ...args]);
    return String(calls.length);
  });
  const main = 'refs/heads/main';
  const tasks = Array.from({ length: 6 }, () => Promise.all([refs.listing('/项目 A'), refs.target('/项目 A', main)]));
  assert.deepEqual(await Promise.all(tasks), Array.from({ length: 6 }, () => ['1', '2']));
  assert.equal(await refs.target('/项目 A', 'refs/remotes/origin/main'), '3');
  assert.equal(await refs.target('/项目 B', main), '4');
  assert.equal(await refs.listing('/项目 B'), '5');
  assert.equal(await refs.target('/项目 A', main), '2');
  assert.equal(calls.length, 5);
});

it('FR-WS-04 重新列出或确认时重读分支，前次失败不妨碍恢复', async () => {
  let target: string | null = 'original';
  const read = async () => {
    if (target === null) throw new Error('missing');
    return target;
  };
  const first = checkoutRefs(read);
  const head = 'refs/heads/main';
  assert.equal(await first.target('/项目', head), 'original');
  target = null;
  await assert.rejects(checkoutRefs(read).target('/项目', head), /missing/);
  target = 'moved';
  assert.equal(await checkoutRefs(read).target('/项目', head), 'moved');
});
