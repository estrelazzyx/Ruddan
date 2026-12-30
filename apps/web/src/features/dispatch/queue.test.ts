// FR-ORG-15、FR-RMT-16。模拟请求已送达、客户端恰好没有取得回执的两段中断。
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transport, TransportMethodName, TransportParams } from '../../lib/transport.ts';
import { deliver, verifyChoice } from './deliver.ts';
import { current, discard, DispatchError, enqueue, firstFor, reroute, validateJobs, type Job, type Problem } from './queue.ts';
import { tabOutbox } from './storage.ts';
import { readCatalog, resolveChoice, type Choice, type Target } from './targets.ts';

function problem(code: Problem) {
  return (err: unknown) => err instanceof DispatchError && err.code === code;
}

type Options = { lost?: 'create' | 'send'; bad?: 'create' | 'send' | 'get'; revoked?: 'list' | 'create' | 'get' };
let counter = 0;

function fixture(options: Options = {}) {
  const box = tabOutbox('owner-' + ++counter);
  const selection: Choice = {
    project: 'p', root: '/mock/p', agent: { driver: 'codex', instance: null, label: '' },
  };
  const profile = { id: 'instance', driverId: 'codex', label: 'Review' };
  const projects = [{ id: 'p', root: selection.root, title: 'p' }];
  const thread = { id: 'chat', environmentId: 'B', projectId: 'p', cwd: selection.root, isArchived: false,
    mode: 'supervised', workspace: 'root', driverId: 'codex', provider: { instanceId: null as string | null } };
  const create: TransportParams<'thread.create'>[] = [];
  const send: TransportParams<'thread.send'>[] = [];
  let state: ReturnType<Target['status']> = 'online';
  const status = (value: typeof state) => { state = value; };
  const client = {
    supports: () => true,
    async call(method: TransportMethodName, params: unknown) {
      switch (method) {
        case 'project.list':
          if (options.revoked === 'list') status('unavailable');
          return { projects };
        case 'provider.adapters':
          return { adapters: [
            { id: 'codex', capabilities: { output: 'structured', detectsTurnEnds: true, permissionModes: ['supervised'] } },
            { id: 'claude', capabilities: { output: 'structured', detectsTurnEnds: false, permissionModes: ['supervised'] } },
            { id: 'opencode', capabilities: { output: 'structured', detectsTurnEnds: true, permissionModes: ['full'] } },
            { id: 'pty', capabilities: { output: 'terminal', permissionModes: ['supervised'] } },
          ] };
        case 'provider.instances':
          return { instances: [profile] };
        case 'thread.create': {
          const input = params as TransportParams<'thread.create'>;
          create.push(input);
          thread.provider.instanceId = input.providerInstanceId ?? null;
          if (options.lost === 'create') { delete options.lost; throw new Error('create lost'); }
          if (options.revoked === 'create') status('unavailable');
          return { commandId: options.bad === 'create' ? 'other' : input.commandId, accepted: true, thread };
        }
        case 'thread.get':
          if (options.revoked === 'get') status('unavailable');
          return { thread: options.bad === 'get' ? { ...thread, cwd: '/other/p' } : thread };
        case 'thread.send': {
          const input = params as TransportParams<'thread.send'>;
          send.push(input);
          if (options.lost === 'send') { delete options.lost; throw new Error('send lost'); }
          return { commandId: options.bad === 'send' ? 'other' : input.clientMessageId, accepted: true };
        }
        default: throw new Error(method);
      }
    },
  } as unknown as Transport;
  const target: Target = { client, status: () => state, id: 'B', key: 'B-1', name: 'B',
    address: 'b.example', primary: false, temporary: false };
  const other: Target = { ...target, status: () => 'online', id: 'A', key: 'A-2', name: 'A', primary: true };
  const list = [target, other];
  const job = (id: string, selected = target): Job => ({
    target: selected.key, id, revision: 0, prompt: '  ' + id + '\n写测试', state: 'queued', choice: null, at: 1,
  });
  const add = async (id: string, to = target) => {
    const next = job(id, to);
    await box.update(rows => enqueue(rows, list, next));
    return next;
  };
  return { box, target, other, list, selection, create, send, thread, projects, profile, status, job, add };
}

test('排队只给当前在线的备选，移动至目标队尾，两个旧视图均不能再改派或投递', async () => {
  const { box, target, other, list, selection, create, status, job, add } = fixture();
  const first = await add('first', other);
  status('offline');
  const original = job('second');
  const result = await box.update(rows => enqueue(rows, list, original));
  assert.equal(result.ready, false);
  assert.deepEqual(result.alternatives, [other.key]);
  const moved = await box.update(rows => reroute(rows, list, original, other.key, selection, 'browser'));
  assert.equal(firstFor(await box.read(), moved), false);
  status('online');
  await assert.rejects(box.update(rows => reroute(rows, list, original, other.key, selection, 'browser')), problem('stale'));
  await assert.rejects(deliver(box, target, original, selection), problem('stale'));
  await assert.rejects(deliver(box, other, moved, selection), problem('earlier'));
  assert.equal(create.length, 0);
  await box.update(rows => discard(rows, first));
  const rows = await box.read();
  assert.deepEqual(rows.map(row => row.id), [original.id]);
  assert.equal(firstFor(rows, moved), true);
  assert.equal(moved.target, other.key);
  assert.equal(moved.prompt, original.prompt);
});

test('来源失效、备选不可用和空设备不能人工转派，失败保持原队列', async () => {
  const { box, target, other, list, selection, status, add } = fixture();
  const from = await add('A', other);
  const to = await add('B');
  const move = (old: Job, key: string, user = 'phone') =>
    box.update(rows => reroute(rows, list, old, key, selection, user));
  await assert.rejects(move(to, other.key, ' '), problem('unavailable'));
  await assert.rejects(move(to, 'unknown'), problem('unavailable'));
  status('offline');
  await assert.rejects(move(from, target.key), problem('unavailable'));
  status('unavailable');
  await assert.rejects(move(to, other.key), problem('unavailable'));
  assert.deepEqual(await box.read(), [from, to]);
});

test('两个标签页同时确认，只有获准版本能写，已确认回执不留正文、账号和目录', async () => {
  const { box, target, selection, create, send, add } = fixture();
  const job = await add('two-tabs');
  const attempts = await Promise.allSettled([deliver(box, target, job, selection), deliver(box, target, job, selection)]);
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  assert.equal(create.length, 1);
  assert.deepEqual(send, [{ threadId: 'chat', clientMessageId: 'dispatch-send-two-tabs', text: job.prompt }]);
  const [receipt] = await box.read();
  assert.equal(receipt?.state, 'sent');
  assert.equal(receipt?.prompt, '');
  assert.equal(receipt?.choice, null);
  await assert.rejects(deliver(box, target, receipt!, selection), problem('stale'));
});

for (const lost of ['create', 'send'] as const) test('手动核对重试沿用相同编号，禁止改派 · ' + lost, async () => {
  const { box, target, other, list, selection, create, send, add } = fixture({ lost });
  const job = await add('missing');
  await assert.rejects(deliver(box, target, job, selection), /lost/);
  const [saved] = await box.read();
  assert.ok(saved && saved.state === 'locked' && saved.prompt === job.prompt);
  assert.equal(saved.threadId, lost === 'send' ? 'chat' : undefined);
  await assert.rejects(box.update(rows => reroute(rows, list, saved, other.key, selection, 'device')), problem('unavailable'));
  await assert.rejects(deliver(box, target, saved, { ...selection,
    agent: { driver: 'codex', instance: 'instance', label: 'Review' } }), problem('changed'));
  await deliver(box, target, saved, selection);
  assert.equal(create.length, lost === 'create' ? 2 : 1);
  assert.equal(send.length, lost === 'send' ? 2 : 1);
  assert.deepEqual([...new Set(create.map(c => c.commandId))], ['dispatch-create-missing']);
  assert.deepEqual([...new Set(send.map(c => c.clientMessageId))], ['dispatch-send-missing']);
  assert.equal((await box.read())[0]?.state, 'sent');
});

for (const bad of ['create', 'get', 'send'] as const) test('回执或实际目录不一致时不报送达 · ' + bad, async () => {
  const { box, target, selection, send, add } = fixture({ bad });
  const job = await add('different');
  await assert.rejects(deliver(box, target, job, selection), problem(bad === 'get' ? 'changed' : 'receipt'));
  assert.equal(send.length, bad === 'send' ? 1 : 0);
  assert.equal((await box.read())[0]?.state, 'locked');
});

for (const revoked of ['list', 'create', 'get'] as const) test('实时失权后不能继续发送 · ' + revoked, async () => {
  const { box, target, selection, send, add } = fixture({ revoked });
  const job = await add('revoked');
  await assert.rejects(deliver(box, target, job, selection), /unavailable/);
  assert.equal(send.length, 0);
  assert.equal((await box.read())[0]?.state, revoked === 'list' ? 'queued' : 'locked');
});

test('仅显示监督模式并能确认轮次的智能体，配置只发送实例 ID', async () => {
  const { box, target, selection, profile, create, add } = fixture();
  const catalog = await readCatalog(target);
  assert.deepEqual(catalog.agents.map(a => a.instance), [null, 'instance']);
  const selected = { ...selection, agent: catalog.agents[1]! };
  profile.label = 'Other';
  await assert.rejects(verifyChoice(target, selected), problem('changed'));
  profile.label = 'Review';
  await deliver(box, target, await add('profile'), selected);
  assert.deepEqual(create, [{ commandId: 'dispatch-create-profile', projectRoot: selection.root,
    mode: 'supervised', worktree: 'root', providerInstanceId: profile.id }]);
});

test('同名目录或 ID 相同但路径已变时不能点选旧值，新建前再次读目标', async () => {
  const { box, target, selection, projects, create, add } = fixture();
  const job = await add('project');
  projects[0]!.root = '/other/p';
  assert.equal(resolveChoice(await readCatalog(target), selection), null);
  await assert.rejects(deliver(box, target, job, selection), problem('changed'));
  projects[0]!.root = selection.root;
  projects[0]!.id = 'other';
  await assert.rejects(deliver(box, target, job, selection), problem('changed'));
  assert.deepEqual(create, []);
  assert.deepEqual(await box.read(), [job]);
});

test('排队上限和重复编号不会挤走旧任务，取消后的旧窗口不能提交', async () => {
  const { box, add, job, list } = fixture();
  const original = await add('task');
  for (let i = 1; i < 50; i++) await add('item-' + i);
  await assert.rejects(add('task'), problem('stale'));
  await assert.rejects(add('overflow'), problem('full'));
  assert.equal((await box.read()).length, 50);
  await box.update(rows => discard(rows, original));
  assert.throws(() => current([], original), problem('stale'));
  await assert.rejects(box.update(rows => enqueue(rows, list, { ...job('bad'), prompt: ' ' })), problem('invalid'));
});

test('损坏的记录不会复用，已提交仅留最近 20 项，浏览器所有者相互隔离', async () => {
  const { box, job } = fixture();
  const next = job('job');
  const receipt = { ...next, state: 'sent' as const, threadId: 't', prompt: '' };
  for (const bad of [null, [{}], [next, next], [{ ...next, threadId: 't' }], [{ ...next, state: 'locked' }],
    [{ ...next, choice: { project: 'p' } }], [{ ...receipt, prompt: 'keep' }], [{ ...receipt, revision: -1 }]]) {
    assert.throws(() => validateJobs(bad), problem('storage'));
  }
  await box.update(rows => {
    rows.push(next);
    for (let n = 0; n <= 20; n++) rows.push({ ...receipt, id: 'done-' + n });
  });
  const rows = await box.read();
  assert.equal(rows.length, 21);
  assert.deepEqual(rows[0], next);
  assert.equal(rows[1]?.id, 'done-1');
  assert.deepEqual(await tabOutbox('other-owner').read(), []);
});
