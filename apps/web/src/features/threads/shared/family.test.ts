import assert from 'node:assert/strict';
import test from 'node:test';
import { chatLink, chatTree } from './family.ts';

const a = { environmentId:'local', id:'a' }, b = { ...a, id:'b' };
const child = { ...a, id:'child', delegatedFrom:'a' };
const sibling = { ...child, id:'c2' }, sub = { ...child, id:'grandchild', delegatedFrom:'child' };

test('主子对话按实际关系相邻，新消息带整组提前，保留同级顺序', () => {
  assert.deepEqual(chatTree([sub,b,sibling,a,child]), [
    {item:a,depth:0}, {item:sibling,depth:1}, {item:child,depth:1}, {item:sub,depth:2}, {item:b,depth:0},
  ]);
  assert.equal(chatLink(child), '/threads/a?child=child');
  assert.equal(chatLink(child, 'page'), '/threads/child');
  assert.equal(chatLink(a), '/threads/a');
});

test('环境重名和过滤时不把独立对话认作上级，异常循环也不会丢失行', () => {
  const remote = { ...a, environmentId: 'remote' };
  assert.deepEqual(chatTree([child,remote]).map(x => x.depth), [0,0]);
  assert.deepEqual(chatTree([child, { ...a, delegatedFrom:'child' }]).map(x=>x.item.id), ['child','a']);
});
