import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { keyActions } from '../../../lib/keybindings.ts';
import { findSettings, settingTargets, type SectionItem } from './indexing.ts';

const groups: SectionItem[] = [['chat','聊天'],['providers','智能体提供方'],['keys','快捷键'],
  ['environment','会话'],['diff','差异与 PR'],['sidebar','项目'],['browser','浏览器']];
const access = {agent:true, git:true, host:true};

test('programs, model effort and shortcuts lead to the matching controls in both languages', () => {
  const cases: [string, string][] = [
    ['Claude', 'agent-claude'], ['Claude程序路径', 'agent-claude'], ['Claude 强度','model-claude'],
    ['Claude的推理强度', 'model-claude'], ['opus5.5', 'model-claude'], ['claude-opus-5-5','model-claude'],
    ['OPUS ５．５','model-claude'], ['Codex effort','model-codex'], ['OpenAI强度','model-codex'],
    ['查看当前变更快捷键','key-changes'], ['对话详情快捷键', 'key-details'], ['侧边栏快捷键','key-sidebar'],
    ['聚焦输入框快捷键','key-compose'], ['board shortcut','key-board'], ['切换模型快捷键', 'key-model'],
    ['子对话打开方式','childOpen'], ['open child chats','childOpen'],
    ['预览尺寸','browserSize'], ['新工作树起点','gitBase'],
  ];
  for (const en of [true, false]) {
    const targets = settingTargets(groups, en, [], access);
    assert.equal(new Set(targets.map(t => t.to)).size, targets.length);
    for (const [words, setting] of cases) {
      const list = findSettings(targets,words);
      assert.equal(list[0]?.to.split('&setting=')[1], setting, words + ' → ' + list[0]?.to);
    }
    for (const id of keyActions) assert.ok(targets.some(t=>t.to.endsWith('setting=key-' + id)));
    assert.deepEqual(findSettings(targets,'   '),[]);
    assert.deepEqual(findSettings(targets,'__..'),[]);
  }
});

test('a read-only device can find local preferences but not host-only settings', () => {
  const targets = settingTargets([['keys','快捷键'],['chat','聊天'],['diff','差异与 PR'],false],false,[],
    {agent:false,git:false,host:false});
  assert.ok(targets.some(t=>t.to.includes('sendKey')));
  assert.ok(targets.every(t=>!t.to.match(/providers|defaultWork|defaultModel|setting=git|network|triggers/)));
  assert.deepEqual(findSettings(targets,'Claude'),[]);
});

test('只有能访问主机通知设置且接入桌面通道时显示系统授权入口', () => {
  const items: SectionItem[] = [['device','通用']];
  const links: [string,string,string][] = [['notices','通知设置','/settings/notifications']];
  const options = { ...access, desktopAlerts: true };
  const route = '/settings/notifications?focus=desktop';
  for (const en of [true, false]) {
    const targets = settingTargets(items, en, links, options);
    for (const query of ['macOS 系统通知', '通知权限', '桌面通知', 'desktop notifications', 'Mac alerts']) {
      assert.equal(findSettings(targets, query)[0]?.to, route, query);
    }
    assert.ok(!settingTargets(items, en, [], options).some(r => r.to === route));
    assert.ok(!settingTargets(items, en, links, access).some(r => r.to === route));
    assert.equal(findSettings(targets, '静音')[0]?.to, '/settings?panel=device&setting=pageAlerts');
  }
});

test('公网回调、机器人 Webhook 和通用定时入口分别可检索，远程设备不显示主机入口', () => {
  for (const en of [true, false]) {
    const sections: SectionItem[] = [['triggers', en ? 'Scheduled tasks' : '定时任务'], ['bots', en ? 'Chat bots' : '聊天机器人']];
    const targets = settingTargets(sections, en, [], access);
    for (const query of ['公网回调', 'Caddy', 'HTTPS', 'bot webhook', '机器人Webhook', 'public callback', '接入自检', '故障排查', 'bot diagnostics', '验签失败']) {
      assert.equal(findSettings(targets, query)[0]?.panel, 'bots', query);
      assert.deepEqual(findSettings(settingTargets(groups, en, [], {...access, host:false}), query), []);
    }
    assert.equal(findSettings(targets, 'Webhook')[0]?.panel, 'triggers');
  }
});
