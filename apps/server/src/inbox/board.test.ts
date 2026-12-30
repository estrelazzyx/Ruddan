import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../app.ts';
import { Orchestrator } from '../orchestrator.ts';
import { Store } from '../store.ts';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import { WakeManager, type Wake } from '../wake/index.ts';
import { describeFailure, formatWaited, type ApprovalDetails, type InboxChange, type InboxEntry } from './board.ts';
import { Inbox, type InboxSource } from './index.ts';

interface Kit {
  dir: string;
  db: ReturnType<typeof openDb>;
  store: Store;
  inbox: Inbox;
  orchestrator: Orchestrator;
  projects: Map<string, string>;
  approvals: Map<string, ApprovalDetails>;
  changes: InboxChange[];
  now(): number;
  advance(ms: number): void;
  /** 模拟服务重启：关掉再打开同一个数据库，收件箱重建。 */
  reopen(): void;
  cleanup(): void;
}

/** 收件箱加上内核真实的 Store 与编排器。 */
function setup(): Kit {
  const s = scratch('inbox');
  let clock = 1_000_000;
  const now = (): number => clock;
  const projects = new Map<string, string>();
  const approvals = new Map<string, ApprovalDetails>();
  const changes: InboxChange[] = [];
  let db = openDb(s.dir);

  const build = (database: ReturnType<typeof openDb>): { store: Store; inbox: Inbox } => {
    const state = new Store(database);
    const source: InboxSource = {
      store: state,
      environment: { id: 'env-1', name: '这台 Mac' },
      projectOf: (threadId) => projects.get(threadId) ?? null,
      approvalOf: (threadId, requestId) => approvals.get(`${threadId}:${requestId}`) ?? null,
    };
    const board = new Inbox(database, source, { now });
    board.subscribe((change) => changes.push(change));
    return { store: state, inbox: board };
  };

  const first = build(db);
  const orchestrator = new Orchestrator({
    store: first.store,
    hasDriver: () => true,
    resolveCommand: async (command) => ({ command, warning: null }),
    now,
  });
  // 接线方式就是这一行：每提交一条事件，收件箱对一次账。
  orchestrator.subscribe(() => first.inbox.refresh());

  const kit: Kit = {
    dir: s.dir,
    db,
    store: first.store,
    inbox: first.inbox,
    orchestrator,
    projects,
    approvals,
    changes,
    now,
    advance: (ms) => {
      clock += ms;
    },
    reopen: () => {
      kit.db.close();
      kit.db = openDb(s.dir);
      const next = build(kit.db);
      kit.store = next.store;
      kit.inbox = next.inbox;
    },
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  return kit;
}

async function createThread(kit: Kit, commandId: string, title: string): Promise<string> {
  const receipt = await kit.orchestrator.execute({
    commandId,
    type: 'thread.create',
    title,
    driverId: 'fake',
    command: ['/fake/agent'],
    cwd: kit.dir,
  });
  assert.ok(receipt.ok, JSON.stringify(receipt));
  if (!receipt.ok || receipt.threadId === undefined) throw new Error('建线程失败');
  return receipt.threadId;
}

const askPermission = (kit: Kit, threadId: string, requestId: string, summary: string): void =>
  kit.orchestrator.recordProviderEvent(threadId, {
    type: 'permission.request',
    requestId,
    summary,
    options: [
      { id: 'allow', label: '允许' },
      { id: 'deny', label: '拒绝' },
    ],
  });

const keys = (items: InboxEntry[]): string[] => items.map((item) => item.key);
const lastChange = (kit: Kit): InboxChange => {
  const change = kit.changes.at(-1);
  if (change === undefined) throw new Error('没有收到任何 inbox.changed');
  return change;
};

describe('待办收件箱（FR-INB-01 到 08）', () => {
  it('FR-INB-07 实际装配按当前摘要归属项目，文字增量不逐个回查其他线程', async (t) => {
    const tmp = scratch('inbox-reads');
    const app = createApp({ dataDir: tmp.dir, adapters: new Map(), knownBinaries: [], idleReclaim: false });
    const core = app.orchestrator;
    const store = core.store;
    try {
      store.transaction(tx => {
        for (let i = 0; i < 30; i++) {
          tx.insertThread({
            id: 't' + i, title: '会话' + i, driverId: 'fake', command: [process.execPath], cwd: tmp.dir,
            env: null, mode: 'supervised', workspace: 'root', projectRoot: i % 2 === 0 ? tmp.dir : null,
            providerInstanceId: null, model: null, now: Date.now(),
          });
        }
      });
      const lookup = t.mock.method(store, 'getThread');
      core.recordProviderEvent('t0', { type: 'text.delta', text: '正在处理' });
      assert.ok(lookup.mock.calls.every(call => call.arguments[0] === 't0'), '不应读取无关线程');
      const inbox = core.modules.inbox;
      for (const threadId of ['t0', 't1']) {
        inbox.raise({ threadId, reason: 'question', since: Date.now() - 1000, waitedMs: 1000 });
      }
      lookup.mock.resetCalls();
      assert.deepEqual(inbox.list({ projectRoot: tmp.dir }).items.map(item => item.threadId), ['t0']);
      assert.equal(inbox.list().items.find(item => item.threadId === 't1')?.projectRoot, null);
      assert.equal(lookup.mock.callCount(), 0, '临时线程的空项目也是有效结果');
      // 自定义映射可以显式剥离项目。它返回 null 时不能再回落到摘要里的路径。
      const overridden = new Inbox(store.db, { store, environment: core.environment, projectOf: () => null });
      assert.equal(overridden.list({ projectRoot: tmp.dir }).items.length, 0);
      // 保留旧库中仍挂有待办、但已不在活动列表中的线程的项目归属。
      store.transaction(tx => tx.setArchived('t0', true, Date.now()));
      assert.deepEqual(inbox.list({ projectRoot: tmp.dir }).items.map(item => item.threadId), ['t0']);
    } finally {
      await app.close();
      tmp.cleanup();
    }
  });

  it('FR-INB-11 推荐项在待办、线程历史与重开数据库后保持一致，只认有效 ID', async () => {
    const kit = setup();
    try {
      const threadId = await createThread(kit, 'c1', '方案选择');
      const options = [{ id: 'a', label: '方案甲' }, { id: 'B-02', label: '方案乙' }];
      const cases = [
        { requestId: 'with', recommendedOptionId: 'B-02', expected: 'B-02' },
        { requestId: 'absent', recommendedOptionId: null, expected: null },
        { requestId: 'invalid', recommendedOptionId: 'b-02', expected: null },
      ];
      for (const { requestId, recommendedOptionId } of cases) {
        kit.orchestrator.recordProviderEvent(threadId, {
          type: 'question', requestId, text: '选哪个？', options, recommendedOptionId,
        });
      }
      const verify = () => {
        const history = kit.store.readEvents(threadId, 1, 100).map(event => event.payload);
        const tasks = kit.inbox.list().items;
        assert.equal(tasks.length, cases.length);
        for (const { requestId, expected } of cases) {
          const id = kit.store.listOpenInboxItems(threadId).find(item => item.requestId === requestId)?.id;
          const task = tasks.find(item => item.key === id);
          const event = history.find(item => item.type === 'question' && item.requestId === requestId);
          assert.ok(task && event?.type === 'question');
          assert.equal(task.recommendedOptionId, expected);
          assert.deepEqual(task.options, expected ? [options[0], { ...options[1], recommended: true }] : options);
          assert.deepEqual(event.options, task.options);
        }
      };
      verify();
      kit.reopen();
      verify();
    } finally { kit.cleanup(); }
  });

  it('FR-INB-05 同一个审批在待处理时和已处理后再次到达，只留一张原始卡', async () => {
    const kit = setup();
    try {
      const threadId = await createThread(kit, 'c1', '重复审批');
      askPermission(kit, threadId, 'same', '首次审批');
      askPermission(kit, threadId, 'same', '重复送达');
      const items = kit.inbox.list().items;
      assert.equal(items.length, 1);
      const response = await kit.orchestrator.execute({
        commandId: 'answer', type: 'inbox.respond', itemId: items[0]!.key, response: { optionId: 'deny' },
      });
      assert.ok(response.ok);
      askPermission(kit, threadId, 'same', '已答复后再次送达');
      assert.equal(kit.orchestrator.getThread(threadId)?.status, 'running');
      assert.equal(kit.inbox.list().items.length, 0);
      const cards = kit.store.readEvents(threadId, 1, 100).map(e => e.payload).filter(event => event.type === 'permission.request');
      assert.deepEqual(cards.map(card => card.summary), ['首次审批']);
    } finally { kit.cleanup(); }
  });

  it('FR-INB-03、05 无效审批只留提示，同标识更正后的审批不会挂到旧内容上', async () => {
    const kit = setup();
    try {
      const threadId = await createThread(kit, 'c1', '更正审批');
      askPermission(kit, threadId, 'retry', '错'.repeat(4097));
      askPermission(kit, threadId, 'retry', '错'.repeat(4097));
      assert.equal(kit.inbox.list().items.length, 0);
      askPermission(kit, threadId, 'retry', '更正后的内容');
      const history = kit.store.readEvents(threadId, 1, 100).map(event => event.payload);
      assert.deepEqual(history.filter(event => event.type === 'permission.request').map(event => event.summary), ['更正后的内容']);
      assert.deepEqual(kit.inbox.list().items.map(item => item.summary), ['更正后的内容']);
      assert.ok(history.some(event => event.type === 'notice' && event.message.includes('审批')));
    } finally { kit.cleanup(); }
  });

  it('FR-INB-05、11 相同提问只显示一张卡，答复后重复送达不会重新挂起线程', async () => {
    const kit = setup();
    try {
      const threadId = await createThread(kit, 'c1', '重复提问');
      const ask = () => kit.orchestrator.recordProviderEvent(threadId, {
        type: 'question', requestId: 'same', text: '选哪个？', options: null,
      });
      ask();
      ask();
      const items = kit.inbox.list().items;
      assert.equal(items.length, 1);
      const response = await kit.orchestrator.execute({
        commandId: 'answer', type: 'inbox.respond', itemId: items[0]!.key, response: { text: '甲' },
      });
      assert.ok(response.ok);
      ask();
      assert.equal(kit.orchestrator.getThread(threadId)?.status, 'running');
      assert.equal(kit.inbox.list().items.length, 0);
      assert.equal(kit.store.readEvents(threadId, 1, 100).filter(event => event.payload.type === 'question').length, 1);
    } finally { kit.cleanup(); }
  });

  it('FR-INB-01、02 四类待办汇成一份队列，每项写明类型、线程、项目、环境、等了多久和一句话摘要', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题1');
      const t2 = await createThread(kit, 'c2', '标题2');
      kit.projects.set(t1, '/proj/a');
      kit.approvals.set(`${t1}:req-1`, { command: ['npm', 'test'], paths: null, agentName: 'reviewer-bot' });

      askPermission(kit, t1, 'req-1', '想运行测试');
      kit.orchestrator.recordProviderEvent(t2, {
        type: 'question',
        requestId: 'q-1',
        text: '用哪个分支？',
        options: [{ id: 'main', label: 'main' }],
      });
      kit.advance(5000);

      let listed = kit.inbox.list();
      assert.deepEqual(
        listed.items.map((item) => [
          item.kind,
          item.threadTitle,
          item.projectRoot,
          item.environmentId,
          item.summary,
          item.waitedMs,
          item.action,
          item.command,
          item.agentName,
          item.options,
          item.recommendedOptionId,
          item.snoozedUntil,
        ]),
        [
          [
            'approval',
            '标题1',
            '/proj/a',
            'env-1',
            '想运行测试',
            5000,
            'respond',
            ['npm', 'test'],
            'reviewer-bot',
            [
              { id: 'allow', label: '允许' },
              { id: 'deny', label: '拒绝' },
            ],
            null,
            null,
          ],
          ['question', '标题2', null, 'env-1', '用哪个分支？', 5000, 'respond', null, null, [{ id: 'main', label: 'main' }], null, null],
        ],
        '审批排在提问前面',
      );

      // FR-INB-05 处理后立即消失；所有设备同时收到 inbox.changed
      const approvalKey = listed.items[0]?.key ?? '';
      const answered = await kit.orchestrator.execute({
        commandId: 'resp-1',
        type: 'inbox.respond',
        itemId: approvalKey,
        response: { optionId: 'allow' },
      });
      assert.ok(answered.ok, JSON.stringify(answered));
      listed = kit.inbox.list();
      assert.equal(keys(listed.items).includes(approvalKey), false, '处理后立即消失');
      const removed = lastChange(kit);
      assert.deepEqual([removed.removed, removed.added, removed.changed], [[approvalKey], [], []]);
      assert.equal(removed.revision, 3, '审批出现、提问出现、审批消失，一共三次变化');
      assert.equal(removed.at, kit.now());
      assert.equal(listed.revision, 3);
      assert.equal(kit.inbox.refresh(), null, '没有变化时不涨修订号');
      assert.equal(kit.inbox.list().revision, 3);

      const questionKey = listed.items[0]?.key ?? '';
      const replied = await kit.orchestrator.execute({
        commandId: 'resp-2',
        type: 'inbox.respond',
        itemId: questionKey,
        response: { text: '用 main' },
      });
      assert.ok(replied.ok, JSON.stringify(replied));

      // 两个线程都做完一轮：属于项目的 t1 进“待审查”，临时线程 t2 不进
      kit.orchestrator.recordProviderEvent(t1, { type: 'turn.ended', reason: 'completed' });
      kit.orchestrator.recordProviderEvent(t2, { type: 'turn.ended', reason: 'completed' });
      assert.deepEqual(
        kit.inbox.list().items.map((item) => [item.kind, item.threadId, item.action, item.options]),
        [['review', t1, 'review', null]],
      );

      // t2 失败：进“失败待处理”，排在待审查前面
      kit.advance(3000);
      kit.orchestrator.commit(t2, [{ type: 'error', message: '进程起不来' }], { state: 'failed', reason: 'spawn-failed' });
      listed = kit.inbox.list();
      assert.deepEqual(
        listed.items.map((item) => [item.kind, item.threadId, item.summary, item.action, item.waitedMs, item.projectRoot]),
        [
          ['failed', t2, '会话启动失败', 'retry', 0, null],
          ['review', t1, '这一轮做完了，等你审查', 'review', 3000, '/proj/a'],
        ],
      );
      assert.deepEqual(listed.summary, {
        total: 2,
        byKind: { approval: 0, failed: 1, question: 0, waiting: 0, review: 1 },
        oldestWaitedMs: 3000,
      });

      // FR-INB-07 可按类型、项目筛选
      assert.deepEqual(keys(kit.inbox.list({ kinds: ['review'] }).items), keys(listed.items).slice(1));
      assert.deepEqual(keys(kit.inbox.list({ projectRoot: '/proj/a' }).items), keys(listed.items).slice(1));
      assert.deepEqual(keys(kit.inbox.list({ kinds: ['approval', 'question'] }).items), []);
      assert.equal(kit.inbox.list({ projectRoot: '/nowhere' }).items.length, 0);
    } finally {
      kit.cleanup();
    }
  });

  it('FR-INB-06、08 展开稍后处理时也能同步内容、改期和关闭，不提前加入首屏', async () => {
    const kit = setup();
    try {
      const thread = await createThread(kit, 'create', '核对变更');
      askPermission(kit, thread, 'req', '检查文件');
      const key = kit.inbox.list().items[0]!.key;
      const until = kit.now() + 60_000;
      assert.ok(kit.inbox.snooze(key, until).ok);
      assert.deepEqual(lastChange(kit).removed, [key]);
      let revision = lastChange(kit).revision;
      const expectOnlyRevision = () => {
        assert.deepEqual(lastChange(kit), { revision: ++revision, at: kit.now(), added: [], removed: [], changed: [] });
        const visible = kit.inbox.list();
        assert.equal(visible.revision, revision);
        assert.equal(visible.summary.total, 0);
        assert.equal(kit.inbox.refresh(), null);
      };
      kit.advance(1000);
      assert.equal(kit.inbox.refresh(), null, '等待时长增长不会重复发事件');
      kit.approvals.set(thread + ':req', { command: null, paths: ['src/new.ts'], agentName: null });
      kit.inbox.refresh();
      expectOnlyRevision();
      assert.deepEqual(kit.inbox.list({ includeSnoozed: true }).items[0]?.paths, ['src/new.ts']);
      assert.ok(kit.inbox.snooze(key, until + 5000).ok);
      expectOnlyRevision();
      assert.ok(kit.inbox.snooze(key, until + 5000).ok);
      assert.equal(lastChange(kit).revision, revision, '相同时间不重复通知');
      const reply = await kit.orchestrator.execute({
        commandId: 'reply', type: 'inbox.respond', itemId: key, response: { optionId: 'deny' },
      });
      assert.ok(reply.ok);
      expectOnlyRevision();
      assert.deepEqual(kit.inbox.list({ includeSnoozed: true }).items, []);
      kit.advance(90_000);
      assert.equal(kit.inbox.refresh(), null, '已关闭的事项到期不会重现');
    } finally { kit.cleanup(); }
  });

  it('FR-INB-08 稍后处理：从首屏收起来，到点重新出现；线程该等的还在等', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题');
      askPermission(kit, t1, 'req-1', '想删数据库');
      const key = kit.inbox.list().items[0]?.key ?? '';
      assert.notEqual(key, '');

      const snoozed = kit.inbox.snooze(key, kit.now() + 60_000);
      assert.ok(snoozed.ok, JSON.stringify(snoozed));
      assert.equal(snoozed.ok && snoozed.entry.snoozedUntil, kit.now() + 60_000);
      assert.equal(kit.inbox.list().items.length, 0, '从首屏收起来');
      assert.equal(kit.store.listOpenInboxItems().length, 1, '内核里这条请求还挂着');
      assert.equal(kit.orchestrator.getThread(t1)?.state, 'waiting', '线程还在等');
      assert.deepEqual(lastChange(kit).removed, [key]);

      kit.advance(59_999);
      const pending = kit.inbox.list();
      assert.equal(pending.items.length, 0);
      assert.equal(pending.asOf, kit.now(), '投影时间和稍后处理到期判断相同');
      kit.advance(1);
      assert.equal(kit.inbox.list().items.length, 1, '到点重新出现');
      assert.deepEqual(lastChange(kit).added, [key]);

      const past = kit.inbox.snooze(key, kit.now() - 1);
      assert.equal(past.ok, false);
      if (!past.ok) assert.equal(past.code, 'invalid-until');
      const missing = kit.inbox.snooze('nope', kit.now() + 1000);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.code, 'not-found');

      assert.ok(kit.inbox.snooze(key, kit.now() + 60_000).ok);
      assert.equal(kit.inbox.unsnooze(key), true, '可以取消稍后处理');
      assert.equal(kit.inbox.list().items.length, 1);
      assert.equal(kit.inbox.unsnooze(key), false);
    } finally {
      kit.cleanup();
    }
  });

  it('略过状态类待办：同一件事不再出现，线程进入新的状态才算新的一件事；审批与提问不能略过', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题1');
      const t2 = await createThread(kit, 'c2', '标题2');
      kit.orchestrator.commit(t2, [{ type: 'error', message: '起不来' }], { state: 'failed', reason: 'spawn-failed' });
      const failedKey = kit.inbox.list().items[0]?.key ?? '';
      assert.deepEqual(kit.inbox.dismiss(failedKey), { ok: true });
      assert.equal(kit.inbox.list().items.length, 0);
      assert.equal(kit.inbox.refresh(), null, '同一件事不再出现');

      // 状态没变，只是又多了一条事件：还是同一件事
      kit.orchestrator.commit(t2, [{ type: 'error', message: '又一条' }]);
      assert.equal(kit.inbox.list().items.length, 0);

      // 恢复之后再次失败：新的一件事
      kit.orchestrator.commit(t2, [], { state: 'idle', reason: 'manual' });
      kit.orchestrator.commit(t2, [{ type: 'error', message: '又失败了' }], { state: 'failed', reason: 'spawn-failed' });
      const again = kit.inbox.list().items;
      assert.equal(again.length, 1);
      assert.notEqual(again[0]?.key, failedKey);

      // 审批不能略过
      askPermission(kit, t1, 'req-1', '想运行测试');
      const approvalKey = kit.inbox.list({ kinds: ['approval'] }).items[0]?.key ?? '';
      const dismissed = kit.inbox.dismiss(approvalKey);
      assert.equal(dismissed.ok, false);
      if (!dismissed.ok) assert.equal(dismissed.code, 'not-dismissible');
      assert.equal(kit.inbox.list({ kinds: ['approval'] }).items.length, 1);
      const missing = kit.inbox.dismiss('nope');
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.code, 'not-found');
    } finally {
      kit.cleanup();
    }
  });

  it('FR-INB-06 inbox.changed：修订号只增不减，没有变化时不通知；启动后的第一次只建立基线；服务重启后接着涨', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题');
      assert.equal(kit.inbox.list().revision, 0);
      assert.deepEqual(kit.changes, [], '启动后的第一次对账只建立基线，不通知');

      kit.orchestrator.recordProviderEvent(t1, { type: 'question', requestId: 'q-1', text: '继续吗？', options: null });
      const first = lastChange(kit);
      assert.deepEqual([first.revision, first.added.length, first.removed, first.changed, first.at], [1, 1, [], [], kit.now()]);
      assert.equal(kit.inbox.refresh(), null);
      assert.equal(kit.changes.length, 1, '重复对账不重复通知');
      const key = kit.inbox.list().items[0]?.key ?? '';

      const replied = await kit.orchestrator.execute({
        commandId: 'resp-1',
        type: 'inbox.respond',
        itemId: key,
        response: { text: '继续' },
      });
      assert.ok(replied.ok, JSON.stringify(replied));
      assert.deepEqual([lastChange(kit).revision, lastChange(kit).removed], [2, [key]]);

      // 服务重启：修订号还在，新收件箱的第一次对账同样只建立基线
      kit.reopen();
      assert.equal(kit.inbox.list().revision, 2);
      assert.equal(kit.inbox.refresh(), null);
      assert.equal(lastChange(kit).revision, 2, '没有因为重启多发一次通知');
    } finally {
      kit.cleanup();
    }
  });

  it('FR-INB-11 首屏上问题只有一行、不超过 140 个字符；线程里仍是原话', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题');
      const original = `接下来\n\n要  改哪个\t分支？${'补充说明。'.repeat(40)}`;
      kit.orchestrator.recordProviderEvent(t1, { type: 'question', requestId: 'q-1', text: original, options: null });
      const entry = kit.inbox.list().items[0];
      assert.ok(entry !== undefined);
      assert.equal(entry.summary.includes('\n'), false, '压成了一行');
      assert.equal(entry.summary.endsWith('…'), true, '太长被截短');
      assert.ok(Array.from(entry.summary).length <= 140);
      assert.equal(kit.store.listOpenInboxItems()[0]?.summary, original, '内核里存的是原话，没有被改写');
    } finally {
      kit.cleanup();
    }
  });

  it('FR-INB-10 没有唤醒源的等待超时后升级成待办；线程被唤醒后这条待办收尾（与唤醒模块真实对接）', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题1');
      kit.projects.set(t1, '/proj/a');
      const woken: Wake[] = [];
      const wake = new WakeManager({
        db: kit.db,
        now: kit.now,
        unboundTimeoutMs: 10 * 60_000,
        setTimer: () => () => {},
        // 接法就是这两处回调。
        escalate: (escalation) => kit.inbox.raise(escalation),
        onWake: (event) => {
          woken.push(event);
          if (event.escalationId !== null) kit.inbox.resolve(event.escalationId, `woken:${event.cause}`);
        },
      });

      // 线程开始等一个没有唤醒源的事
      wake.beginWaiting(t1, { reason: 'pr-open' });
      assert.equal(kit.inbox.list().items.length, 0, '还没超时，不打扰人');

      kit.advance(10 * 60_000);
      const ticked = wake.tick();
      assert.equal(ticked.escalated.length, 1);
      const escalationId = ticked.escalated[0]?.escalationId ?? '';
      assert.notEqual(escalationId, '', '升级回调返回的标识被唤醒模块记下了');

      const listed = kit.inbox.list();
      assert.deepEqual(
        listed.items.map((item) => [item.key, item.kind, item.threadId, item.threadTitle, item.projectRoot, item.summary, item.action, item.waitedMs]),
        [[escalationId, 'waiting', t1, '标题1', '/proj/a', '已经等了 10 分钟没人管：pr-open。需要你看一眼', 'open', 10 * 60_000]],
      );
      assert.deepEqual(lastChange(kit).added, [escalationId]);
      assert.deepEqual(listed.summary.byKind, { approval: 0, failed: 0, question: 0, waiting: 1, review: 0 });

      // 同一段等待不会生成第二条
      const again = kit.inbox.raise({ threadId: t1, reason: 'pr-open', since: kit.now() - 10 * 60_000, waitedMs: 10 * 60_000 });
      assert.equal(again, escalationId);
      assert.equal(kit.inbox.list().items.length, 1);

      // 线程被唤醒：待办收尾
      assert.notEqual(wake.wake(t1, 'external'), null);
      assert.equal(woken.length, 1);
      assert.equal(woken[0]?.escalationId, escalationId);
      assert.equal(kit.inbox.list().items.length, 0, '线程转回进行中，待办消失');
      assert.deepEqual(lastChange(kit).removed, [escalationId]);
      assert.equal(kit.inbox.resolve(escalationId, 'again'), false, '已经收尾过的不会重复收');

      // 不合法的输入不生成待办：唤醒模块会把 null 当成“这次没收”，过一阵再提醒
      assert.equal(kit.inbox.raise({ threadId: '', reason: 'x', since: 0, waitedMs: 1 }), null);
      assert.equal(kit.inbox.raise({ threadId: 't1', reason: '', since: 0, waitedMs: 1 }), null);
      assert.equal(kit.inbox.raise({ threadId: 't1', reason: 'x', since: kit.now() + 1, waitedMs: 1 }), null, '开始时刻不能在未来');
      assert.equal(kit.inbox.raise({ threadId: 't1', reason: 'x', since: 1.5, waitedMs: 1 }), null);
    } finally {
      kit.cleanup();
    }
  });

  it('升级出来的提醒可以直接略过；线程归档或恢复时，它名下的提醒一并收尾', async () => {
    const kit = setup();
    try {
      const t1 = await createThread(kit, 'c1', '标题1');
      const t2 = await createThread(kit, 'c2', '标题2');
      // 把时钟往前拨够，让“三小时前”是一个合法的时刻
      kit.advance(7 * 3_600_000);
      const since = kit.now() - 2 * 60_000;
      const first = kit.inbox.raise({ threadId: t1, reason: 'sub-agents', since, waitedMs: 2 * 60_000 }) ?? '';
      const second = kit.inbox.raise({ threadId: t2, reason: 'question', since: kit.now() - 3 * 3_600_000, waitedMs: 3 * 3_600_000 }) ?? '';
      assert.deepEqual(
        kit.inbox.list().items.map((item) => item.summary),
        ['已经等了 3 小时 0 分钟没人管：question。需要你看一眼', '已经等了 2 分钟没人管：sub-agents。需要你看一眼'],
        '等得久的排在前面',
      );

      assert.deepEqual(kit.inbox.dismiss(first), { ok: true });
      assert.equal(kit.inbox.list().items.length, 1, '略过后不再出现');
      assert.equal(kit.inbox.raise({ threadId: t1, reason: 'sub-agents', since, waitedMs: 2 * 60_000 }), first, '同一段等待还是那一条，不会换一条回来');

      assert.equal(kit.inbox.resolveThread(t1, 'archived'), 1);
      assert.equal(kit.inbox.resolveThread(t1, 'archived'), 0);
      assert.equal(kit.inbox.resolve(second, 'woken:external'), true);
      assert.equal(kit.inbox.list().items.length, 0);
      assert.equal(formatWaited(59_999), '不到 1 分钟');
    } finally {
      kit.cleanup();
    }
  });

  it('失败原因翻译成一句给人看的话', () => {
    assert.equal(describeFailure(null), '线程失败了，原因未知');
    assert.equal(describeFailure('spawn-failed'), '会话启动失败');
    assert.equal(describeFailure('turn:error'), '这一轮出错结束');
    assert.equal(describeFailure('killed:SIGKILL'), '会话被信号 SIGKILL 结束');
    assert.equal(describeFailure('something-new'), '线程失败（something-new）');
  });
});
