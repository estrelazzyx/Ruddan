import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { dockSize, dockPreference, dockDefault } from './dock-size.ts';
import { previewViewport } from './viewport.ts';
import { chatLinks } from '../detail/chat-links.ts';
import { homeAddress, webAddress } from '../../../lib/browser-address.ts';

test('工作区按可用宽度分栏，保留主对话与侧栏的基本输入空间', () => {
  for (const width of [647,760,940,1152,1920]) {
    for (const wanted of [1,25,48,55,75,99]) {
      const size = dockSize(width,780,wanted);
      assert.equal(size.stacked,false);
      assert.ok(size.actual>=size.min && size.actual<=size.max);
      assert.ok(width*size.actual/100 >= 300);
      assert.ok(width*(100-size.actual)/100 >= 324);
    }
  }
  assert.equal(dockSize(576,720,53).stacked,true);
  assert.equal(dockSize(900,455,dockDefault.user!).actual,53);
  assert.equal(dockPreference('user',false),dockPreference('agent',false));
  assert.notEqual(dockPreference('user',false),dockPreference('side',false));
  assert.notEqual(dockPreference('files',true),dockPreference('files',false));
});

test('侧栏网页在桌面保持桌面断点，手机跟随实际可用宽度，预览模式和缩放互不改动', () => {
  assert.equal(previewViewport('auto',true,409,700,0).width,1024);
  assert.equal(previewViewport('auto',false,300,600,0).width,300);
  for (const panel of [253,287,383,515,730,1330]) {
    for (const size of ['desktop','mobile','tablet','fit','auto'] as const) {
      const view = previewViewport(size,true,panel,603,0);
      assert.ok(view.frameWidth<=panel && view.frameHeight<=603);
      assert.ok(view.frameHeight>=602 && view.scale<=1);
      const zoomed=previewViewport(size,true,panel,603,1);
      assert.equal(view.width,zoomed.width);
      assert.equal(zoomed.frameWidth,zoomed.width);
    }
  }
  assert.equal(previewViewport('tablet',false,332,700,0.5).frameWidth,384);
});

test('浏览器允许本地开发地址和明确的网页地址，不能嵌套本应用、保存带参数的主页', () => {
  const self='http://127.0.0.1:47110';
  assert.equal(webAddress('localhost:3000/test?q=1#page',self),'http://localhost:3000/test?q=1#page');
  assert.equal(homeAddress('example.com/app', self),'https://example.com/app');
  assert.equal(homeAddress('[::1]:3000',self),'http://[::1]:3000/');
  for (const bad of ['javascript:alert(1)', 'file:///tmp/abc', 'https://user:secret@example.com', self+'/x', 'a.b\n.b', 'http://']) {
    assert.equal(webAddress(bad,self),null);
  }
  for (const bad of ['example.com/?q=test','example.com/#anchor','example.com/?']) assert.equal(homeAddress(bad,self),null);
});

test('聊天网页链接保留标点、显式展示真实站点并跳过图片和不支持的地址', () => {
  const self='http://127.0.0.1:47110';
  assert.deepEqual(chatLinks('打开 [预览](http://localhost:3000/dev)。', self),
    ['打开 ',{href:'http://localhost:3000/dev',text:'预览',host:'localhost:3000'},'。']);
  assert.deepEqual(chatLinks('看 https://example.com/foo(bar)！', self),
    ['看 ',{href:'https://example.com/foo(bar)',text:'https://example.com/foo(bar)'},'！']);
  for (const plain of ['![预览](https://example.com/p.png)','消息内容',self+'/#/threads',
    'https://user:secret@example.com/path','https://example.com/\u202efoo']) assert.equal(chatLinks(plain,self),null);
});