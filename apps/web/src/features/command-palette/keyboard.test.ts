import assert from 'node:assert/strict';
import { it } from 'node:test';
import { activeIndex, moveIndex, paletteAction, visibleCommands } from './keyboard.ts';
import { rankByQuery } from './rank.ts';

it('FR-I18N-02 候选期间的方向键、确认键和撤销键都留给输入法', () => {
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Home', 'End', 'Process']) {
    assert.equal(paletteAction({ key }, true, '拼', true), 'ime');
    assert.equal(paletteAction({ key, isComposing: true }, false, '拼', true), 'ime');
    assert.equal(paletteAction({ key, isComposing: false, keyCode: 229 }, false, '拼', true), 'ime');
  }
  assert.equal(paletteAction({ key: 'k', metaKey: true }, true, '', true), 'ime');
  assert.equal(paletteAction({ key: 'Escape' }, false, '拼', true), null);
  assert.equal(paletteAction({ key: 'Enter' }, false, '拼', true), 'run');
  assert.equal(paletteAction({ key: 'Enter', repeat: true }, false, '拼', true), 'ignore');
});

it('FR-OPS-03 空查询首尾定位，有输入时保留 Home/End、选区与系统组合键', () => {
  assert.equal(paletteAction({ key: 'Home' }, false, '', false), 'first');
  assert.equal(paletteAction({ key: 'End' }, false, '', true), 'last');
  for (const key of ['Home', 'End']) assert.equal(paletteAction({ key }, false, '搜', false), null);
  for (const key of ['ArrowUp', 'ArrowDown', 'Enter', 'Home', 'End']) {
    for (const flag of ['defaultPrevented', 'metaKey', 'altKey', 'shiftKey', 'ctrlKey']) {
      assert.equal(paletteAction({ key, [flag]: true }, false, '', true), null);
    }
  }
  assert.equal(paletteAction({ key: 'ArrowUp' }, false, '', true), 'previous');
  assert.equal(paletteAction({ key: 'ArrowDown' }, false, '项目', false), 'next');
  assert.equal(paletteAction({ key: 'n', ctrlKey: true }, false, 'a', true), 'next');
  assert.equal(paletteAction({ key: 'p', ctrlKey: true }, false, '', true), 'previous');
  for (const key of ['n', 'p']) {
    assert.equal(paletteAction({ key, ctrlKey: true }, false, 'a', false), null);
    assert.equal(paletteAction({ key, ctrlKey: true, shiftKey: true }, false, 'a', true), null);
  }
});

it('FR-I18N-02 空列表没有选中项，单项和首尾循环不会跑出列表', () => {
  assert.equal(activeIndex([], null), -1);
  for (const move of ['first', 'last', 'previous', 'next'] as const) {
    assert.equal(moveIndex(-1, 0, move), -1);
    assert.equal(moveIndex(0, 1, move), 0);
  }
  assert.equal(moveIndex(2, 3, 'next'), 0);
  assert.equal(moveIndex(0, 3, 'previous'), 2);
  assert.equal(moveIndex(1, 3, 'first'), 0);
  assert.equal(moveIndex(1, 3, 'last'), 2);
});

it('FR-OPS-03 动态插入和重排后以标识保留同名选项，移除后立即回到第一项', () => {
  const one = { id: 'one', label: '生成报告' };
  const two = { id: 'two', label: '生成报告' };
  const added = { id: 'three', label: '新命令' };
  assert.equal(activeIndex([one, two], null), 0);
  assert.equal(activeIndex([one, two], two.id), 1);
  assert.equal(activeIndex([added, one, two], two.id), 2);
  assert.equal(activeIndex([two, added, one], two.id), 0);
  assert.equal(activeIndex([added, one], two.id), 0);
  assert.equal(activeIndex([], two.id), -1);
});

it('FR-OPS-03 搜索排序后保留前 20 个线程，其他匹配命令不受上限影响', () => {
  const threads = Array.from({ length: 30 }, (_, i) => ({ group: 'thread', label: '审查 ' + i, id: String(i) }));
  const best = { group: 'thread', label: '审查', id: 'exact' };
  const page = { group: 'navigate', label: '打开审查', id: 'page' };
  const result = visibleCommands(rankByQuery([...threads, best, page], '审查'));
  assert.equal(result.length, 21);
  assert.equal(result[0], best);
  assert.ok(result.includes(page));
  assert.equal(result.filter(r => r.group === 'thread').length, 20);
  assert.equal(result.includes(threads.at(-1)!), false);
});
