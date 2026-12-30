import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RaceComparison, RaceSummary } from '@marina/contracts';
import type { ModelChoice, ModelSource } from '../models/choice.ts';
import { candidateName, candidates, defaults, matchingFile, nextOption, resultKey, reviewPaths, selectedLane } from './options.ts';

function provider(driverId: string, instanceId: string | null = null): ModelSource {
  return { driverId, instanceId, label: instanceId ?? driverId, capabilities: {
    permissionModes: ['supervised'], detectsTurnEnds: true, structuredRequests: true, reportsUsage: true,
    supportsFork: false, supportsRollback: false, supportsImageInput: false, supportsResume: false,
    supportsModelSelection: true, supportsTurnEffort: true, output: 'structured',
  }};
}
const sources = [provider('claude'), provider('claude', 'a2'), provider('codex'), provider('opencode')];
const parent: ModelChoice = { driverId: 'claude', instanceId: 'a2', model: 'claude-opus-5-5', effort: 'max' };

test('竞速优先当前模型和另一个智能体，默认不继承高消耗设置', () => {
  const initial = defaults(sources, parent);
  assert.deepEqual(initial, [{ driverId:'claude', instanceId:'a2', model:'claude-opus-5-5' },
    { driverId:'codex', instanceId:null, model:null }]);
  assert.equal(nextOption(sources, initial, parent)?.driverId, 'opencode');
  assert.deepEqual(defaults([], parent), []);
  assert.equal(candidates(sources, parent, initial).valid, true);
  assert.equal(candidates(sources, parent, [...initial, ...initial, parent]).valid, false);
});

test('两个账号或两种强度不能把同一模型算作不同方案，允许同一驱动不同型号', () => {
  const picks = [{ ...parent, effort: 'low' }, { ...parent, instanceId: null }];
  assert.equal(candidates(sources, parent, picks).rows[1]?.duplicate, true);
  const result = candidates(sources, parent, [parent, { ...parent, model:'sonnet', effort:undefined }]);
  assert.equal(result.valid, true);
  assert.deepEqual(result.items[0], {
    driverId:'claude', model:'claude-opus-5-5', providerInstanceId:'a2', effort:'max',
  });
  assert.match(candidateName(result.items[0]!,false), /5\.5.*最高/);
  assert.equal(candidates([sources[0]!], parent, defaults([sources[0]!],parent)).valid, false);
});

test('恢复竞速草稿时不把消失的账号、强度静默改成其他配置', () => {
  const picks = [parent, { driverId:'codex', instanceId:null, model:'gpt-5.5', effort:'high' }];
  const changed = sources.map(s => ({ ...s, capabilities: { ...s.capabilities, supportsTurnEffort:false } }));
  assert.equal(candidates(sources, parent, picks).valid, true);
  assert.equal(candidates(sources.filter(s => s.instanceId !== 'a2'), parent, picks).valid, false);
  assert.equal(candidates(changed, parent, picks).valid, false);
});

const lane: RaceComparison = {
  taskId:'t', attemptId:'a', childThreadId:'c', driverId:'codex', state:'completed',
  reason:null, version:'original', branch:'branch', head:'head', eligible:true, blocked:null,
  includesUncommitted:true, diff:[], additions:1, deletions:1, bytes:10,
};
test('同一任务等行数变化后取消旧选择，不从首条、同名或已失效的结果推断胜出者', () => {
  const selected = { taskId:lane.taskId, version:'original' };
  assert.equal(selectedLane([lane],null), null);
  assert.equal(selectedLane([lane],selected),lane);
  for (const change of [{ taskId:'t2' }, {version:'new'}, {version:null}, {eligible:false}, {blocked:'changed' as const}]) {
    assert.equal(selectedLane([{...lane,...change}],selected),null);
  }
});

test('方案组的任务、尝试、保存状态和发布结果都会刷新比较', () => {
  const race: RaceSummary = { raceId:'r', title:'a', prompt:'a', base:'base', baseRef:'main',
    threadId:'p', state:'finished', createdAt:0, lanes:[lane] };
  for (const diff of [{attemptId:'b'}, {taskId:'t2'}, {waitingForCheckpoint:true}, {state:'failed' as const}]) {
    assert.notEqual(resultKey(race), resultKey({...race,lanes:[{...lane,...diff}]}));
  }
  assert.notEqual(resultKey(race), resultKey({...race,state:'published'}));
});

test('同文件优先，仍能查看单侧新增、改名或目录相同的文件', () => {
  const file = (path:string, oldPath:string|null=null): RaceComparison['diff'][number] => ({
    status:oldPath ? 'renamed' : 'modified', path, oldPath,
    additions:1, deletions:1, isBinary:false, hunks:[],
  });
  const first = { ...lane, diff:[file('example.js'),file('src/a.js'),file('src/b.js','old.js')] };
  const second = { ...lane, diff:[file('test/a.js'),file('src/a.js')] };
  assert.deepEqual(reviewPaths([first,second]),['src/a.js','example.js','src/b.js','test/a.js']);
  assert.deepEqual(reviewPaths([second,first]),['src/a.js','test/a.js','example.js','src/b.js']);
  assert.equal(matchingFile(first,'old.js')?.path,'src/b.js');
  assert.equal(matchingFile(first,'test/a.js'),undefined);
});
