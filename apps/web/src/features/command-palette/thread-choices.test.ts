import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ThreadSummary } from '../../lib/transport.ts';
import { rankByQuery } from './rank.ts';
import { threadChoices } from './thread-choices.ts';

function thread(id: string, patch: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id, title: '修复导出', projectId: '/Users/private-project/app', projectTitle: 'Ruddan',
    environmentId: 'private-id', environmentName: 'private-host', driverId: 'codex',
    provider: { instanceId: 'private-instance', label: 'private-account', model: 'private-model',
      capabilities: { permissionModes: [], detectsTurnEnds: true, structuredRequests: true, reportsUsage: true,
        supportsFork: false, supportsRollback: false, supportsImageInput: true, supportsResume: false, output: 'structured' } },
    model: 'private-model', mode: 'supervised', command: ['/opt/private-bin', '--private-key'],
    cwd: '/Users/private-home/work', workspace: 'root', branch: 'private-branch',
    status: 'idle', state: 'idle', stateReason: 'private-state', statusReason: 'private-status',
    waitingFor: { reason: 'private-prompt', wakeSource: 'private-wake' }, openInboxCount: 0,
    isPinned: false, isArchived: false, sessionAlive: false, createdAt: 1, updatedAt: 1, lastSeq: 1,
    ...patch,
  };
}

it('FR-OPS-03 先列置顶，其余保持服务端顺序，不按客户端时间重排或改动原数据', () => {
  const rows = [thread('a'), thread('b', { isPinned: true }), thread('c', { updatedAt: 500 }),
    thread('d', { isPinned: true, updatedAt: 900 }), thread('e', { isArchived: true, isPinned: true })];
  const before = structuredClone(rows);
  const choices = threadChoices(rows, 'zh-CN');
  assert.deepEqual(choices.map(c => c.id), ['thread:b', 'thread:d', 'thread:a', 'thread:c']);
  assert.deepEqual(rankByQuery(choices, '置顶').map(c => c.id), ['thread:b', 'thread:d']);
  assert.deepEqual(rows, before);
});

it('FR-OPS-03 标题、项目、驱动及中英文关键词可搜索，临时线程和空标题随语言切换', () => {
  const rows = [thread('a'), thread('b', { driverId: 'claude', title: '  ', projectId: null, projectTitle: null })];
  for (const locale of ['zh-CN', 'en'] as const) {
    const choices = threadChoices(rows, locale);
    const search = (q: string) => rankByQuery(choices, q).map(item => item.id);
    assert.deepEqual(search('导出'), ['thread:a']);
    assert.deepEqual(search('ruddan'), ['thread:a']);
    assert.deepEqual(search('codex'), ['thread:a']);
    assert.deepEqual(search('Claude'), ['thread:b']);
    assert.deepEqual(search('临时'), ['thread:b']);
    assert.deepEqual(search('temporary'), ['thread:b']);
    for (const query of ['thread', '线程', '对话']) assert.equal(search(query).length, 2);
    assert.equal(choices[0]!.label, '修复导出');
    assert.equal(choices[0]!.detail, 'Ruddan · codex');
    assert.equal(choices[1]!.label, locale === 'en' ? 'Untitled thread' : '未命名线程');
    assert.equal(choices[1]!.detail, locale === 'en' ? 'Temporary thread · claude' : '临时线程 · claude');
  }
});

it('同名子任务的编号随父级保存，快找不以当前列表顺序重新编号', () => {
  const first = thread('one', {delegatedFrom:'parent', taskNumber:1});
  const next = thread('next', {delegatedFrom:'parent', taskNumber:2});
  for (const rows of [[first,next],[next,first]]) {
    const choices = threadChoices([thread('parent',{childCount:2}),...rows],'zh-CN');
    assert.equal(choices.find(c => c.id==='thread:next')!.detail.split(' · ')[0],'子对话 #2');
    assert.deepEqual(rankByQuery(choices,'#1').map(c => c.id),['thread:one']);
  }
});

it('同名主对话、子对话和侧边聊天可按角色区分，也遵守设备的子对话打开偏好', () => {
  const rows = [thread('P#1', { childCount: 2 }), thread('C&1', { delegatedFrom: 'P#1' }),
    thread('S', { sideOf: 'P#1' })];
  for (const lang of ['zh-CN','en'] as const) {
    const choices = threadChoices(rows, lang);
    assert.deepEqual(choices.map(c => c.detail.split(' · ')[0]), lang === 'en' ?
      ['Parent chat', 'Child chat', 'Side chat'] : ['主对话', '子对话', '侧边聊天']);
    for (const [q,id] of [['主对话','P#1'],['child chat','C&1'],['侧聊','S']] as const)
      assert.deepEqual(rankByQuery(choices,q).map(c => c.id), ['thread:' + id]);
    assert.equal(choices[1]!.to, '/threads/P%231?child=C%261');
    assert.equal(choices[2]!.to, '/threads/S');
    assert.equal(threadChoices(rows,lang,'page',true)[2]!.to, '/threads/P%231?side=S');
    assert.equal(threadChoices([rows[2]!],lang,'split',true)[0]!.to, '/threads/S');
    assert.equal(threadChoices(rows,lang,'page')[1]!.to, '/threads/C%261');
    assert.ok(!JSON.stringify(choices).includes('private-'));
  }
});

it('不可见、无效或属于其他环境的主对话不会被拼进导航地址或关键词', () => {
  const child = thread('only', { delegatedFrom: 'parent' });
  for (const other of [{environmentId:'other'}, {isArchived:true}, {driverId:''}]) {
    const choices = threadChoices([child,thread('parent',other)], 'zh-CN');
    assert.equal(choices[0]!.to, '/threads/only');
  }
  const [entry] = threadChoices([thread('only',{delegatedFrom:'/Users/private-owner'})], 'en');
  assert.equal(entry!.to, '/threads/only');
  assert.ok(!JSON.stringify(entry).includes('private-'));
});

it('FR-OPS-03 项目搜索按原有项目名匹配，新旧项目名不互相替换', () => {
  const choices = threadChoices([thread('old', { projectTitle: 'Marina' }), thread('new')], 'zh-CN');
  assert.deepEqual(rankByQuery(choices, 'marina').map(item => item.id), ['thread:old']);
  assert.deepEqual(rankByQuery(choices, 'ruddan').map(item => item.id), ['thread:new']);
});

it('FR-OPS-03 同名线程只给项目和驱动也相同的项目加区分标记，支持按标记筛选', () => {
  const rows = [thread('t1'), thread('t2', { projectId: '/private-project-2' }), thread('t3', { driverId: 'claude' }),
    thread('t4', { projectTitle: 'Works' }), thread('t5', { title: '另一个标题' })];
  const choices = threadChoices(rows, 'en');
  assert.equal(new Set(choices.map(c => c.label + c.detail)).size, 5);
  assert.deepEqual(rankByQuery(choices, '#2').map(c => c.id), ['thread:t2']);
  assert.equal(choices[2]!.detail, 'Ruddan · claude');
  assert.equal(choices[3]!.detail, 'Works · codex');
  assert.equal(choices[4]!.detail, 'Ruddan · codex');
});

it('FR-OPS-03 过滤空白、控制字符、越界与残缺标识，去重，保留需要编码的合法标识', () => {
  const id = '演示/分支 #1?x=2%';
  const bad = ['', '   ', ' abc', 'a\nb', 'ab\u0000', 'p\u202e', '\ud800', '..', '../project', '/private-home', 'a'.repeat(129)];
  const choices = threadChoices([...bad.map(value => thread(value)), thread('bad-driver', { driverId: '/private-driver' }),
    thread(id), thread(id, { title: '重复' })], 'zh-CN');
  assert.equal(choices.length, 1);
  assert.equal(choices[0]!.id, 'thread:' + id);
  assert.equal(choices[0]!.to, '/threads/' + encodeURIComponent(id));
  assert.equal(choices[0]!.label, '修复导出');
});

it('FR-OPS-03 只投影面板所需字段。目录、命令、提供方私有标签、正文和隐藏控制符均不进入搜索', () => {
  const raw = { ...thread('a', { title: '  修复\n导出\u202e ', projectTitle: '\t 工作区\u200b  ' }), body: 'private-body' };
  const choices = threadChoices([raw, thread('b', { title: '失败：/Users/private-user/file', projectTitle: 'C:\\private-dir' }),
    thread('c', { title: 'https://private.example.invalid', projectId: null, projectTitle: 'private-project' })], 'zh-CN');
  assert.deepEqual(Object.keys(choices[0]!).sort(), ['detail', 'id', 'keywords', 'label', 'to']);
  assert.equal(choices[0]!.label, '修复 导出');
  assert.equal(choices[0]!.detail, '工作区 · codex');
  assert.equal(choices[1]!.label, '未命名线程');
  assert.equal(choices[1]!.detail, '未命名项目 · codex');
  assert.doesNotMatch(JSON.stringify(choices), /private|Users|[\p{Cf}\p{Cc}]/u);
  assert.deepEqual(rankByQuery(choices, 'private'), []);
});
