import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelSource } from './choice.ts';
import { changeKind, driverName, effortName, modelName } from './choice.ts';
import { allowedID, listModels, rowKey } from './catalog.ts';

const source: ModelSource = {
  driverId: 'codex', instanceId: 'work', label: '工作',
  capabilities: {
    permissionModes: [], detectsTurnEnds: true, structuredRequests: true, output: 'structured',
    supportsModelSelection: true, supportsTurnModel: true, supportsTurnEffort: true,
    supportsFork: false, supportsRollback: false, supportsResume: true, supportsImageInput: true, reportsUsage: true,
  },
};
const current = { driverId: 'codex', instanceId: 'work', model: 'gpt-6.1-sol', effort: 'high' };

test('FR-PRV-08 仅同身份且驱动支持时允许直接随消息改变模型或强度，其他情况先预览', () => {
  const kind = (data: Partial<typeof current>) => changeKind(current, { ...current, ...data }, source.capabilities);
  assert.equal(kind({}), 'same');
  assert.equal(kind({ effort: 'low' }), 'turn');
  assert.equal(kind({ model: 'team/deploy:v1' }), 'turn');
  assert.equal(kind({ driverId: 'claude' }), 'preview');
  assert.equal(kind({ instanceId: 'personal' }), 'preview');
  assert.equal(changeKind(current, { ...current, model: null }, source.capabilities), 'preview');
  assert.equal(changeKind(current, { ...current, model: 'other' }, { ...source.capabilities, supportsTurnModel: false }), 'preview');
});

test('FR-PRV-08 仅向支持的模型显示相应强度，选择不会跨实例、跨模型继承', () => {
  const rows = listModels(source, current, [], false, '');
  assert.equal(rows.find(item => item.model === current.model)?.effort, 'high');
  assert.ok(rows.filter(item => item.model !== current.model).every(item => !item.effort));
  assert.equal(rows.find(item => item.model === 'gpt-5.5')?.levels.at(-1), 'xhigh');
  assert.equal(rows.find(item => item.model === 'gpt-6.3-astra')?.levels.at(-1), 'persistent');
  assert.equal(rows[0]?.model, null);
  const other = { ...source, instanceId: 'personal' };
  assert.ok(listModels(other, current, [], false, '').every(row => !row.effort));
  const opaque = { ...current, model: '部署/测试模型:v4' };
  assert.ok(listModels(source, opaque, [opaque], false, '').filter(item => item.model === opaque.model).length === 1);
  assert.ok(!listModels(other, current, [opaque], false, '').some(item => item.model === opaque.model));
  assert.notEqual(rowKey(current), rowKey({ ...current, instanceId: other.instanceId }));
  const auto = { ...source, capabilities: { ...source.capabilities, supportsTurnModel: false, supportsModelSelection: false } };
  assert.deepEqual(listModels(auto, current, [opaque], true, '').map(row => row.model), [null]);
});

test('FR-THR-05 搜索支持显示名与原 ID，手工指定模型保留大小写，不接收参数或控制符', () => {
  const rows = (query: string) => listModels(source, current, [], false, query);
  assert.equal(rows('GPT-6.1 Sol')[0]?.model, current.model);
  assert.equal(rows('gpt-6.1-sol').length, 1);
  assert.equal(rows('  Team/reason:mini  ')[0]?.model, 'Team/reason:mini');
  assert.equal(rows('  Team/reason:mini  ')[0]?.custom, true);
  assert.equal(rows('Team/reason:mini')[0]?.levels.length, 0);
  for (const id of ['--model', '', 'with\na newline', 'bad\0id', 'bad\x7f', 'a'.repeat(201)]) assert.equal(allowedID(id), false);
  assert.equal(allowedID('a'.repeat(200)), true);
  assert.equal(modelName('gpt-6.1-sol'), 'GPT-6.1 Sol');
  assert.equal(modelName('MixedCase:latest'), 'MixedCase:latest');
  assert.equal(driverName('claude', true), 'Claude Code');
  assert.equal(effortName('high', false), '高');
});

test('Claude 精确版本、跟随别名和账号默认值可分别选择，搜索不生成半截模型 ID', () => {
  const claude = { ...source, driverId: 'claude', capabilities: {
    ...source.capabilities, supportsTurnModel: false, supportsTurnEffort: false,
  } };
  const old = { driverId: 'claude', instanceId: 'work', model: 'sonnet' };
  const rows = (query = '') => listModels(claude, old, [], false, query);
  const all = rows();
  assert.equal(all[0]?.model, null);
  for (const [id, title] of [['claude-sonnet-5-6', 'Claude Sonnet 5.6'], ['claude-opus-5-6', 'Claude Opus 5.6'],
    ['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-fable-5-2', 'Claude Fable 5.2']] as const) {
    assert.equal(all.find(r => r.model === id)?.name, title);
    assert.deepEqual(rows(title).map(r => r.model), [id]);
    assert.equal(rows(id)[0]?.custom, undefined);
    assert.equal(changeKind(old, { ...old, model: id }, claude.capabilities), 'preview');
  }
  assert.ok(all.every(r => !r.levels.length && !r.effort));
  assert.equal(all.filter(r => r.model === 'sonnet').length, 1);
  assert.equal(rows('sonn').some(r => r.custom), false);
  assert.equal(rows('5.6').filter(r => !r.custom).length, 2);
  assert.equal(rows('sonnet')[0]?.model, 'sonnet');
  assert.equal(rows('Team/model:Latest')[0]?.model, 'Team/model:Latest');
  assert.equal(modelName('claude-opus-4-7'), 'Claude Opus 4.7');
  assert.equal(modelName('team/claude-opus-4-7'), 'team/claude-opus-4-7');
});

test('Claude 与 Codex 按具体型号给出档位，跨厂商和跨账号不继承同名参数', () => {
  const claude: ModelSource = { ...source, driverId: 'claude', capabilities: { ...source.capabilities, supportsTurnModel: false } };
  const selected = { ...current, driverId: 'claude', model: 'claude-opus-5-5', effort: 'max' };
  const rows = listModels(claude, selected, [], false, 'opus5.5');
  assert.deepEqual(rows.map(row => row.model), ['claude-opus-5-5']);
  assert.equal(rows[0]?.group, 'version');
  assert.equal(rows[0]?.effort, 'max');
  const full = ['low', 'medium', 'high', 'xhigh', 'max'];
  for (const model of [null, 'opus', 'claude-opus-5-5', 'claude-opus-5-5[1m]', 'claude-sonnet-5-5']) {
    const row = listModels(claude, { ...selected, model }, [], false, '').find(r => r.model === model)!;
    assert.deepEqual(row.levels, full);
    assert.equal(changeKind(row, { ...row, effort: 'low' }, claude.capabilities), 'turn');
    assert.equal(changeKind(row, { ...row, effort: undefined }, claude.capabilities), 'turn');
  }
  assert.deepEqual(listModels(claude, selected, [], false, 'claude-sonnet-4-6')[0]?.levels, ['low','medium','high','max']);
  assert.deepEqual(listModels(claude, selected, [], false, 'team/agent-x')[0]?.levels, []);
  assert.equal(listModels({ ...claude, instanceId: 'personal' }, selected, [], false, 'opus 5.5')[0]?.effort, undefined);
  const codex = listModels(source, selected, [], false, 'gpt-5.5')[0]!;
  assert.deepEqual(codex.levels, ['low','medium','high','xhigh']);
  assert.equal(codex.effort, undefined);
  assert.equal(effortName('max', false, 'codex'), 'Max');
  assert.equal(effortName('max', false, 'claude'), '最高');
});
