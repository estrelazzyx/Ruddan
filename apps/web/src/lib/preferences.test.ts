import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { choices, preferenceDefaults, readPreferences, sendOnEnter } from './preferences.ts';
import { chord, defaultKeys, parseKeys, validKey } from './keybindings.ts';

test('设备偏好只接受已声明的值，默认值及每档选项可完整恢复', () => {
  assert.deepEqual(readPreferences(preferenceDefaults),preferenceDefaults);
  for (const [key, allowed] of Object.entries(choices)) {
    for (const value of allowed) assert.deepEqual(readPreferences({[key]:value}),{[key]:value});
  }
  assert.deepEqual(readPreferences({permission:'fullAccess', browserSize:'320', chatLineHeight:109,
    chatWidth:'full',diffTabSize:2, groupTools:'yes',terminalFontSize:'12',terminalFocus:false}),
    {chatWidth:'full',diffTabSize:2,terminalFocus:false});
});

test('发送键遵守触摸键盘、换行和输入法状态，新对话表单不抢回车', () => {
  const enter = {key:'Enter',ctrlKey:false, metaKey:false,shiftKey:false,altKey:false,nativeEvent:{isComposing:false,keyCode:13}};
  assert.equal(sendOnEnter(enter,'auto',false),true);
  assert.equal(sendOnEnter(enter,'auto',false,true),false);
  assert.equal(sendOnEnter(enter,'enter',true),false);
  assert.equal(sendOnEnter(enter,'mod-enter',false),false);
  assert.equal(sendOnEnter({...enter,metaKey:true},'mod-enter',true),true);
  for (const change of [{shiftKey:true},{altKey:true},{key:'Tab'},{nativeEvent:{isComposing:true,keyCode:13}},
    {nativeEvent:{isComposing:false,keyCode:229}}]) {
    assert.equal(sendOnEnter({...enter,ctrlKey:true,...change},'enter',false),false);
  }
});

test('快捷键跨平台规范化，保留系统组合，同一组合只能绑定一次', () => {
  const k = {code:'KeyB',key:'ß',metaKey:true,ctrlKey:false,altKey:true,shiftKey:false};
  assert.equal(chord(k),'mod+alt+b');
  assert.equal(chord({...k,ctrlKey:true}),'');
  assert.equal(chord({...k,metaKey:false}),'');
  for (const reserved of ['mod+k','mod+z','mod+shift+t','Escape','Enter','shift+f']) assert.equal(validKey(reserved),false);
  for (const value of Object.values(defaultKeys)) assert.ok(validKey(value));
  assert.deepEqual(parseKeys({details:'mod+b'}),defaultKeys);
  assert.deepEqual(parseKeys({details:'mod+shift+f'}),{...defaultKeys,details:'mod+shift+f',findMessages:''});
  assert.deepEqual(parseKeys({settings:'mod+k',sidebar:'',details:'mod+b'}),{...defaultKeys,sidebar:'',details:'mod+b'});
});