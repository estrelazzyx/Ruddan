import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingDelegateCommand, pendingFindCommand, pendingRaceCommand, pendingSideCommand, pendingModeCommand, slashKey, slashOptions, slashPosition, type SlashAction, type SlashActions } from './slash.ts';

const commands: SlashAction[] = ['model', 'board', 'goal', 'plan', 'chat', 'new', 'attach', 'mention', 'terminal',
  'side', 'files', 'browser', 'pr', 'delegate', 'race', 'changes', 'history', 'settings', 'help', 'review', 'search','find'];
const actions: SlashActions = {};
for (const key of commands) actions[key] = () => assert.fail('不能在搜索时执行回调');
const options = (text: string) => slashOptions(text, actions, false);

test('派给子对话只在指令行生效，关闭列表后不当做主对话的正文发送', () => {
  for (const word of ['delegate','委派','派给子对话','子任务','TASK','delegation']) {
    const line = '/' + word + ' 接手测试';
    assert.equal(pendingDelegateCommand(line), true);
    assert.equal(options(line)[0]?.key, 'delegate');
    assert.equal(options(line)[0]?.value, '接手测试');
  }
  for (const path of ['/delegate/dir','X /委派','/tasks.md','/task-test']) {
    assert.equal(pendingDelegateCommand(path), false);
  }
});

test('查找和快找都不发送正文，路径不当成查找命令', () => {
  for (const name of ['find', '查找', '查消息', '搜索正文']) {
    const text = '/' + name + ' my task';
    assert.equal(options(text)[0]?.key, 'find');
    assert.equal(options(text)[0]?.value, 'my task');
    assert.equal(pendingFindCommand(text), true);
  }
  assert.equal(options('/search')[0]?.key, 'search');
  assert.equal(pendingFindCommand('/search'), true);
  for (const path of ['/find/one','/search.md','a/find','/find-more']) assert.equal(pendingFindCommand(path), false);
});

test('竞速指令仅起草任务，未获授权时不列出，不误认路径', () => {
  for (const word of ['race','比较方案','竞速','多方案','Compare']) {
    const input = '/' + word + ' 分别实现';
    assert.equal(pendingRaceCommand(input), true);
    assert.equal(options(input)[0]?.key, 'race');
    assert.equal(options(input)[0]?.value, '分别实现');
    assert.deepEqual(slashOptions(input, {}, true), []);
  }
  for (const word of ['/race/a','/race.md','/compare.diff']) assert.equal(pendingRaceCommand(word),false);
});

test('侧边聊天指令只提取问题，不会当成主对话内容或文件路径', () => {
  for (const word of ['side', 'BTW', '旁聊', '侧边聊天']) {
    const text = '/' + word + ' 解释一下\n下一段';
    assert.equal(pendingSideCommand(text), true);
    const [result] = options(text);
    assert.equal(result?.key, 'side');
    assert.equal(result?.value, '解释一下\n下一段');
    assert.deepEqual(slashOptions(text, {}, true), []);
  }
  for (const word of ['/side/demo', ' /side', '/btw.txt', 'side']) assert.equal(pendingSideCommand(word), false);
});

test('只列出当前输入框提供的动作，不会执行回调', () => {
  const all = options('/');
  assert.deepEqual(all.filter(x => x.action).map(x => x.key).sort(), [...commands].sort());
  assert.equal(new Set(all.map(x => x.key)).size, all.length);
  const help = slashOptions('/', { help: actions.help }, true);
  assert.deepEqual(help.filter(x => !x.template).map(x => x.key), ['help']);
  assert.deepEqual(slashOptions('/plan 只读', {}, true), []);
  assert.deepEqual(slashOptions('/委派', {}, false), []);
});

test('中英文关键词可交叉检索，完整指令排在相似词前', () => {
  assert.equal(options('/AGENT')[0]?.key, 'model');
  assert.equal(options('/模')[0]?.key, 'model');
  assert.equal(options('/diff')[0]?.key, 'changes');
  assert.equal(slashOptions('/计划', actions, true)[0]?.title, 'Plan mode');
  assert.equal(slashOptions('/子任务', actions, true)[0]?.key, 'delegate');
  assert.equal(options('/test')[0]?.exact, true);
});

test('切换目标、计划与对话模式只移除前缀和首个分隔符，保留其余正文', () => {
  for (const [prefix, key] of [['/goal ', 'goal'], ['/PLAN\t', 'plan'], ['/计划　', 'plan'],
    ['/目标\r\n', 'goal'], ['/chat\n', 'chat']]) {
    const body = '  先写计划\n/注意 @同伴 🧭  ';
    const rows = options(prefix + body);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.key, key);
    assert.equal(rows[0]?.value, body);
    assert.equal(rows[0]?.action, actions[key as SlashAction]);
  }
  assert.equal(options('/plan')[0]?.value, '');
});

test('模式别名与发送保护采用同一词表，菜单收起或缺少回调时仍能识别原文', () => {
  for (const word of ['goal', '目标模式', '任务目标', 'objective', 'plan', '计划模式', '规划', 'PLANNING',
    'chat', '普通对话', '对话', 'normal']) {
    for (const suffix of ['', ' 正文', '\u00a0正文', '\r\n正文']) {
      const value = '/' + word + suffix;
      assert.ok(pendingModeCommand(value), value);
      assert.equal(options(value)[0]?.value, suffix ? '正文' : '');
      assert.deepEqual(slashOptions(value, {}, false), []);
    }
  }
  for (const text of ['/', '/pl', '/goal.txt', '/plan/a', '/规划/文档', '/chatty', '/fix', '正文 /plan']) {
    assert.equal(pendingModeCommand(text), false, text);
  }
});

test('模板带本地化标识、保留参数，只提供可编辑文字', () => {
  const templates = slashOptions('/', {}, false);
  assert.deepEqual(templates.map(x => x.key), ['explain', 'test', 'fix', 'summarize', 'refactor', 'docs']);
  for (const row of templates) {
    assert.ok(row.template && row.value.endsWith('\n') && !row.action);
    const en = slashOptions('/' + row.key + ' context', {}, true)[0]!;
    assert.ok(en.template && en.value.endsWith('\ncontext') && !en.action);
    assert.notEqual(en.title, row.title);
    assert.notEqual(en.value, row.value + 'context');
  }
});

test('不拦截路径、未知命令、带参数的半截指令或正文中的斜杠', () => {
  for (const value of ['', ' /goal', 'hello /goal', '\n/plan', '/ content', '/usr/path', '/etc', '//host',
    '/goal/file', 'https://a/b', '/test.ts', '/fix-me', '/abc123', '/未知', '/g xxx', '/'.repeat(3)]) {
    assert.deepEqual(options(value), [], value);
  }
});

test('方向键循环，Tab 和回车选择，Esc 关闭，空结果不吞键', () => {
  assert.equal(slashKey('ArrowDown', 3, 2), 0);
  assert.equal(slashKey('ArrowUp', 3, 0), 2);
  assert.equal(slashKey('ArrowUp', 1, 0), 0);
  assert.equal(slashKey('Escape', 2, 1), 'close');
  for (const key of ['Tab', 'Enter']) assert.equal(slashKey(key, 2, 0), 'choose');
  for (const key of ['Tab', 'Escape', 'ArrowDown', 'Enter']) assert.equal(slashKey(key, 0, 0), null);
  assert.equal(slashKey('ArrowLeft', 2, 1), null);
});

test('菜单贴近输入框，考虑软键盘顶起的可视窗口与页面滚动', () => {
  for (const [width, height, offsetLeft, offsetTop] of [[320, 568, 0, 0], [375, 298, 0, 170],
    [568, 215, 0, 120], [280, 161, 63, 332], [1280, 720, 0, 0]] as const) {
    const view = { width, height, offsetTop, offsetLeft };
    for (const y of [-80, 12, height / 2, height - 70, height + 90]) {
      const field = { left: width / 2, top: offsetTop + y, bottom: offsetTop + y + 48, width: 560 };
      const box = slashPosition(field, view);
      const top = box.up ? box.top - box.height : box.top;
      assert.ok(box.left >= offsetLeft + 8 && box.left + box.width <= offsetLeft + width - 8);
      assert.ok(top >= offsetTop + 8 && top + box.height <= offsetTop + height - 8);
      const space = box.up ? y - 16 : height - y - 48 - 16;
      assert.equal(box.height, Math.max(54, Math.min(356, height - 16, space)));
      if (space >= 54) assert.ok(box.up ? box.top <= field.top - 8 : box.top >= field.bottom + 8);
      if (y === height - 70) assert.ok(box.up && box.top <= field.top);
      if (y === 12) assert.ok(!box.up && box.top >= field.bottom);
    }
  }
});
