/**
 * 命令面板的搜索与排序（FR-OPS-03）。运行：node --test apps/web/src/features/command-palette/
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rankByQuery } from './rank.ts';

const commands = [
  { id: 'inbox', label: '收件箱', keywords: 'inbox 待办' },
  { id: 'threads', label: '线程', keywords: 'threads' },
  { id: 'new', label: '新建线程', keywords: 'new thread start' },
  { id: 'review', label: '审查', keywords: 'review diff' },
  { id: 'settings', label: '设置', keywords: 'settings' },
  { id: 'notify', label: '通知设置', keywords: 'notification settings' },
  { id: 'pairing', label: '共享与访问', keywords: 'sharing access pair devices' },
  { id: 'theme-dark', label: '外观：深色', keywords: 'theme appearance dark' },
  { id: 'theme-light', label: '外观：浅色', keywords: 'theme appearance light' },
];

const ids = (query: string): string[] => rankByQuery(commands, query).map((command) => command.id);

describe('没有输入时', () => {
  it('原样列出，先后不变', () => {
    assert.deepEqual(ids(''), commands.map((command) => command.id));
    assert.deepEqual(ids('   '), commands.map((command) => command.id));
  });
});

describe('中文', () => {
  it('名字开头的最前', () => {
    assert.equal(ids('设置')[0], 'settings');
    assert.deepEqual(ids('设置'), ['settings', 'notify'], '“通知设置”里也有这两个字');
  });

  it('名字里有的也能搜到', () => {
    assert.deepEqual(ids('线程'), ['threads', 'new']);
    assert.deepEqual(ids('访问'), ['pairing']);
  });

  it('对不上的不返回', () => {
    assert.deepEqual(ids('麦克风'), []);
  });
});

describe('英文，不分大小写', () => {
  it('词的开头', () => {
    assert.deepEqual(ids('SET'), ['settings', 'notify']);
  });

  it('关键字里的也能搜到', () => {
    assert.deepEqual(ids('dark'), ['theme-dark']);
    assert.deepEqual(ids('access'), ['pairing']);
    assert.deepEqual(ids('NEW'), ['new']);
  });

  it('名字对不上时按顺序对得上的字母也算，越紧凑越靠前', () => {
    assert.deepEqual(ids('stng'), ['settings', 'notify'], '标签是中文，靠关键字里的 settings 按顺序对上；两处一样贴合，按原来的先后');
  });

  it('单个字母只按开头算（按包含算一个字母能命中一大片）', () => {
    assert.deepEqual(ids('x'), []);
    assert.deepEqual(ids('z'), []);
    // 标签是中文，所以这四个都只是关键字里有以 s 开头的词（start、settings、sharing）；同样贴合就按原来的先后。
    assert.deepEqual(ids('s'), ['new', 'settings', 'notify', 'pairing']);
  });

  it('同样贴合的保持原来的先后', () => {
    assert.deepEqual(ids('外观'), ['theme-dark', 'theme-light']);
  });
});

describe('不改动传进来的数组', () => {
  it('返回的是新数组', () => {
    const snapshot = commands.map((command) => command.id).join(',');
    rankByQuery(commands, '线程');
    assert.equal(commands.map((command) => command.id).join(','), snapshot);
  });
});
