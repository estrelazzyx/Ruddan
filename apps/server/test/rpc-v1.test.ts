/**
 * 契约 v1 的方法层：设置、项目、待办、作用域与访客限制。直接调 dispatch，不经过套接字。
 */
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  LOCAL_CONNECTION_SCOPES,
  RpcError,
  SCOPES,
  type EnvironmentSettings,
  type InboxChange,
  type InboxListing,
  type ProjectInfo,
  type RpcResult,
  type Scope,
  type ThreadSummary,
} from '@marina/contracts';
import { createApp, type App } from '../src/app.ts';
import { IMPLEMENTED_METHODS, dispatch, type Connection } from '../src/rpc.ts';
import { FakeAdapter } from './fake-adapter.ts';
import { tempDir, waitFor } from './helpers.ts';
import { makeRepo } from '../src/workspace/test-helpers.ts';

interface TestConnection extends Connection {
  /** 切换到实时推送的线程。 */
  followed: string[];
}

function connect(scopes: readonly Scope[], restrictToThread?: string): TestConnection {
  const followed: string[] = [];
  return {
    scopes,
    ...(restrictToThread === undefined ? {} : { restrictToThread }),
    followed,
    catchUp: () => undefined,
    follow: (threadId) => {
      followed.push(threadId);
    },
    unfollow: () => true,
  };
}

type Booted = { app: App; fake: FakeAdapter; dir: string };

/** 按正式装配起一个服务（不开监听），“fake”驱动记下它收到的每一条输入。 */
function boot(prefix: string): Booted {
  const dir = tempDir(prefix);
  const fake = new FakeAdapter();
  return { app: createApp({ dataDir: dir, adapters: new Map([['fake', fake]]), knownBinaries: [] }), fake, dir };
}

const call = (app: App, conn: Connection, method: string, params?: unknown): Promise<unknown> => dispatch(app.ctx, conn, method, params);

/** 断言这次调用被拒绝，并把拒绝的错误交出来。 */
async function refusal(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof RpcError, `不是 RpcError：${String(error)}`);
    return error;
  }
  throw new Error('这次调用本该被拒绝');
}

const settingsOf = (result: unknown): EnvironmentSettings => (result as { settings: EnvironmentSettings }).settings;
const listingOf = async (app: App, conn: Connection, params: unknown = {}): Promise<InboxListing> =>
  (await call(app, conn, 'inbox.list', params)) as InboxListing;

/** 建一个临时线程。 */
async function scratchThread(app: App, conn: Connection, commandId: string): Promise<string> {
  const created = (await call(app, conn, 'thread.create', { driverId: 'fake', command: [process.execPath], cwd: app.ctx.getStatus().dataDir, commandId })) as RpcResult<'thread.create'>;
  return created.thread.id;
}

describe('设置（FR-PRM-02；FR-OPS-01）', () => {
  it('FR-OPS-02 条件写入只检查指定规则，同时有改动的两台设备只有第一笔生效', async () => {
    const { app } = boot('rpc-rule-concurrent');
    try {
      const a = connect(['env:read', 'settings:write']);
      const b = connect(['env:read', 'settings:write']);
      const initial = await call(app, a, 'settings.get') as RpcResult<'settings.get'>;
      assert.equal(initial.canCheckRule, true);
      const expectedRule = { idleReclaimMs: initial.settings.idleReclaimMs };
      // 其他键的变化不使预览作废，也不能在随后保存时被覆盖。
      await call(app, b, 'settings.update', { patch: { keepDays: 23 } });
      const first = call(app, b, 'settings.update', { expectedRule, patch: { idleReclaimMs: 60_000 } });
      const second = refusal(call(app, a, 'settings.update', { expectedRule, patch: { idleReclaimMs: null } }));
      assert.equal(settingsOf(await first).idleReclaimMs, 60_000);
      assert.equal((await second).code, 'conflict');
      assert.deepEqual(app.settings.get(), { ...initial.settings, keepDays: 23, idleReclaimMs: 60_000 });
      await call(app, a, 'settings.update', { expectedRule: { idleReclaimMs: 60_000 }, patch: { idleReclaimMs: null } });
      await call(app, b, 'settings.update', { expectedRule: { idleReclaimMs: null }, patch: { idleReclaimMs: 600_000 } });
      assert.equal(app.settings.get().idleReclaimMs, 600_000);
      const worktree = { expectedRule: { newThreadsUseWorktree: false }, patch: { newThreadsUseWorktree: true } };
      await call(app, a, 'settings.update', worktree);
      assert.equal((await refusal(call(app, b, 'settings.update', worktree))).code, 'conflict');
    } finally { await app.close(); }
  });

  it('FR-OPS-01、02 条件写入要求能读写，拒绝混入额外键、敏感确认与非法原值', async () => {
    const { app } = boot('rpc-rule-scope');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const before = app.settings.get();
      const expectedRule = { newThreadsUseWorktree: false };
      const patch = { newThreadsUseWorktree: true };
      for (const conn of [connect(['env:read']), connect(['settings:write'])]) {
        assert.equal((await refusal(call(app, conn, 'settings.update', { expectedRule, patch }))).code, 'permission_denied');
      }
      for (const params of [
        { expectedRule, patch: { ...patch, keepAwake: true } }, { expectedRule, patch, confirmToken: 'unexpected' },
        { expectedRule: { ...expectedRule, networkAccess: false }, patch }, { expectedRule, patch: { idleReclaimMs: null } },
        { expectedRule: { keepAwake: false }, patch: { keepAwake: true } },
        { expectedRule: { defaultMode: 'supervised' }, patch: { defaultMode: 'auto' } },
        { expectedRule: { networkAccess: false }, patch: { networkAccess: true } },
        { expectedRule: null, patch }, { expectedRule: {}, patch }, { expectedRule: { newThreadsUseWorktree: 0 }, patch },
        { expectedRule: { idleReclaimMs: 0 }, patch: { idleReclaimMs: null } },
      ]) assert.equal((await refusal(call(app, local, 'settings.update', params))).code, 'invalid_params');
      assert.deepEqual(app.settings.get(), before);
    } finally { await app.close(); }
  });

  it('改新线程的默认模式要二次确认；确认之后新建的线程才按它来', async () => {
    const { app, dir } = boot('rpc-settings');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      assert.equal(settingsOf(await call(app, local, 'settings.get')).defaultMode, 'supervised', '默认是监督');

      const first = await refusal(call(app, local, 'settings.update', { patch: { defaultMode: 'autoAcceptEdits' } }));
      assert.equal(first.code, 'confirmation_required');
      const offered = (first.data ?? {}) as { confirmToken?: string; summary?: string };
      assert.equal(typeof offered.confirmToken, 'string');
      assert.ok(offered.summary?.includes('默认运行模式'), '告诉人要确认的是什么');
      assert.equal(settingsOf(await call(app, local, 'settings.get')).defaultMode, 'supervised', '没确认就不改');

      const done = settingsOf(await call(app, local, 'settings.update', { patch: { defaultMode: 'autoAcceptEdits' }, confirmToken: offered.confirmToken }));
      assert.equal(done.defaultMode, 'autoAcceptEdits');

      // 凭据绑定这次改动的内容：拿它去改成别的档，不算已确认。
      const again = await refusal(call(app, local, 'settings.update', { patch: { defaultMode: 'auto' } }));
      assert.equal(again.code, 'confirmation_required');
      const miscounted = await refusal(
        call(app, local, 'settings.update', { patch: { defaultMode: 'fullAccess' }, confirmToken: (again.data as { confirmToken: string }).confirmToken }),
      );
      assert.equal(miscounted.code, 'confirmation_required');

      // 新建线程按新的默认值来；明确选了的仍以线程自己的选择为准。
      const byDefault = (await call(app, local, 'thread.create', { driverId: 'fake', command: [process.execPath], cwd: dir, commandId: 'after-1' })) as RpcResult<'thread.create'>;
      assert.equal(byDefault.thread.mode, 'autoAcceptEdits');
      const explicit = (await call(app, local, 'thread.create', { driverId: 'fake', command: [process.execPath], cwd: dir, mode: 'supervised', commandId: 'after-2' })) as RpcResult<'thread.create'>;
      assert.equal(explicit.thread.mode, 'supervised');
    } finally {
      await app.close();
    }
    // 设置落在这台机器的数据目录里，重开服务读到的还是它。
    const reopened = createApp({ dataDir: dir, adapters: new Map([['fake', new FakeAdapter()]]), knownBinaries: [] });
    try {
      assert.equal(settingsOf(await call(reopened, connect(LOCAL_CONNECTION_SCOPES), 'settings.get')).defaultMode, 'autoAcceptEdits');
    } finally {
      await reopened.close();
    }
  });

  it('不需要确认的改动直接生效，嵌套的设置以当前值为底合并；有一项不合法就整份不生效；作用域不够被拒', async () => {
    const { app } = boot('rpc-settings-simple');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const before = settingsOf(await call(app, local, 'settings.get'));
      const simple = settingsOf(await call(app, local, 'settings.update', { patch: { keepAwake: true, notifications: { kinds: { approval: false } } } }));
      assert.equal(simple.keepAwake, true);
      assert.equal(simple.notifications.kinds.approval, false);
      assert.deepEqual({ ...simple.notifications, kinds: before.notifications.kinds }, before.notifications, '没提到的通知选项保持原样');

      const bad = await refusal(call(app, local, 'settings.update', { patch: { keepAwake: false, idleReclaimMs: 1 } }));
      assert.equal(bad.code, 'invalid_params');
      assert.equal(settingsOf(await call(app, local, 'settings.get')).keepAwake, true, '不合法的那一份没有生效');

      const unknown = await refusal(call(app, local, 'settings.update', { patch: { 不认识的键: true } }));
      assert.equal(unknown.code, 'invalid_params');

      const reader = connect(['thread:read']);
      assert.equal((await refusal(call(app, reader, 'settings.update', { patch: { keepAwake: false } }))).code, 'permission_denied');
    } finally {
      await app.close();
    }
  });
});

describe('项目（FR-THR-01；FR-WS-08）', () => {
  it('project.open 登记一个目录，list 列出它；approveCommand 只对逐字相同的那一条命令、那一种用途生效', async () => {
    const dir = tempDir('rpc-projects');
    const repo = makeRepo(dir);
    const { app } = boot('rpc-projects-app');
    const root = realpathSync(repo);
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const opened = (await call(app, local, 'project.open', { path: repo })) as { project: ProjectInfo };
      assert.equal(opened.project.root, root, '登记的是真实路径');
      assert.equal(opened.project.title, 'repo');
      const missing = await refusal(call(app, local, 'project.open', { path: join(dir, '不存在') }));
      assert.equal(missing.code, 'invalid_params');

      await call(app, local, 'project.open', { path: repo });
      const listed = (await call(app, local, 'project.list')) as { projects: ProjectInfo[] };
      assert.deepEqual(listed.projects.map((project) => project.root), [root], '再打开一次不会多出一条');

      const install = { projectRoot: repo, kind: 'install', command: ['npm', 'ci'] };
      assert.equal((await refusal(call(app, local, 'project.approveCommand', install))).code, 'conflict', '不能提前批准未声明的命令');
      writeFileSync(join(repo, 'marina.json'), JSON.stringify({ install: install.command }));
      assert.equal((await refusal(call(app, local, 'project.approveCommand', { ...install, command: ['npm', 'install'] }))).code, 'conflict');
      const approved = (await call(app, local, 'project.approveCommand', install)) as { accepted: boolean };
      assert.equal(approved.accepted, true);
      const workspace = app.orchestrator.modules.workspace;
      assert.equal(workspace.commandApproval({ projectRoot: root, kind: 'install', command: ['npm', 'ci'] }).approved, true);
      assert.equal(workspace.commandApproval({ projectRoot: root, kind: 'install', command: ['npm', 'install'] }).approved, false, '批准的是确切的那一条文本');
      assert.equal(workspace.commandApproval({ projectRoot: root, kind: 'verify', command: ['npm', 'ci'] }).approved, false, '批准的是这一种用途');

      // 命令按原样的参数数组传，不经 shell 拆分。
      const shaped = await refusal(call(app, local, 'project.approveCommand', { projectRoot: repo, kind: 'install', command: 'npm ci' }));
      assert.equal(shaped.code, 'invalid_params');
      const nowhere = await refusal(call(app, local, 'project.approveCommand', { projectRoot: join(dir, '不存在'), kind: 'install', command: ['npm', 'ci'] }));
      assert.equal(nowhere.code, 'invalid_params');

      const reader = connect(['thread:read']);
      assert.equal((await refusal(call(app, reader, 'project.open', { path: repo }))).code, 'permission_denied');
    } finally {
      await app.close();
    }
  });
});

describe('待办（FR-INB-01、03、05、06、08）', () => {
  it('做完一轮的项目线程出现在首屏，带着类型、标题、项目与已等待时长；可以稍后处理、取消、略过', async () => {
    const dir = tempDir('rpc-inbox');
    const project = join(dir, 'project');
    mkdirSync(project);
    const { app } = boot('rpc-inbox-app');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const created = (await call(app, local, 'thread.create', { driverId: 'fake', command: [process.execPath], projectRoot: project, commandId: 'c1' })) as RpcResult<'thread.create'>;
      const threadId = created.thread.id;
      await call(app, local, 'thread.send', { threadId, text: '改好了', clientMessageId: 'm1' });
      await waitFor(() => app.orchestrator.getThread(threadId)?.statusReason === 'turn:completed', '等这一轮结束');

      const listing = await listingOf(app, local);
      const review = listing.items.find((item) => item.threadId === threadId);
      assert.ok(review, '首屏上有这一项');
      assert.equal(review.kind, 'review');
      assert.equal(review.action, 'review');
      assert.equal(review.projectRoot, realpathSync(project));
      assert.equal(review.threadTitle, created.thread.title);
      assert.ok(review.waitedMs >= 0);
      assert.equal(listing.summary.byKind.review, 1);

      const until = Date.now() + 60_000;
      await call(app, local, 'inbox.snooze', { itemId: review.id, until });
      const hidden = await listingOf(app, local);
      assert.equal(hidden.items.some((item) => item.id === review.id), false, '暂时从首屏收起来');
      assert.equal(hidden.summary.byKind.review, 0);
      const before = Date.now();
      const all = await call(app, local, 'inbox.list', { includeSnoozed: true }) as RpcResult<'inbox.list'>;
      assert.ok(all.asOf !== undefined && all.asOf >= before && all.asOf <= Date.now(), '列表带上主机采样时刻');
      assert.equal(all.items.find((item) => item.id === review.id)?.snoozedUntil, until);
      assert.equal(all.summary.total, hidden.summary.total, '稍后处理的不计入未读数');
      await call(app, local, 'inbox.unsnooze', { itemId: review.id });
      assert.ok((await listingOf(app, local)).items.some((item) => item.id === review.id), '取消后立刻回来');

      const changes: InboxChange[] = [];
      app.orchestrator.onInboxChange((change) => changes.push(change));
      await call(app, local, 'inbox.dismiss', { itemId: review.id });
      assert.ok(changes.length >= 1, '略过是一次待办变化，所有设备都会收到（FR-INB-06）');
      assert.deepEqual(changes.at(-1)?.removed, [review.id]);
      assert.ok((changes.at(-1)?.revision ?? 0) > listing.revision, '修订号只涨不跌');
      assert.equal((await listingOf(app, local)).items.some((item) => item.id === review.id), false, '处理后立即消失（FR-INB-05）');
    } finally {
      await app.close();
    }
  });

  it('审批卡带着提供方给的确切请求与选项，可以在首屏上直接答复，且只能答复一次', async () => {
    const { app, fake } = boot('rpc-inbox-approval');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const threadId = await scratchThread(app, local, 'c1');
      await call(app, local, 'thread.send', { threadId, text: 'ask-permission', clientMessageId: 'm1' });
      await waitFor(() => app.orchestrator.getThread(threadId)?.status === 'waiting', '等审批请求');

      const pending = await listingOf(app, local, { kinds: ['approval'] });
      const card = pending.items.find((item) => item.threadId === threadId);
      assert.ok(card);
      assert.equal(card.kind, 'approval');
      assert.equal(card.action, 'respond');
      assert.equal(typeof card.requestId, 'string', '条目标识对得上提供方的请求标识');
      assert.deepEqual(card.options?.map((option) => option.id), ['allow', 'deny'], '选项原样透传（FR-PRM-03）');

      const mustAnswer = await refusal(call(app, local, 'inbox.dismiss', { itemId: card.id }));
      assert.equal(mustAnswer.code, 'conflict', '审批必须答复，不能直接略过');

      await call(app, local, 'inbox.resolve', { itemId: card.id, response: { optionId: 'allow' }, commandId: 'answer-1' });
      assert.equal(app.orchestrator.getThread(threadId)?.status, 'running', '答复后待办回到进行中');
      assert.equal(fake.sessions[0]?.received.at(-1), `respond:${card.requestId}:allow`, '答复原样交给提出请求的智能体');
      assert.equal((await listingOf(app, local)).items.some((item) => item.id === card.id), false);

      // 同一个指令标识重放：回执还是成功的，但不会再答一遍（FR-THR-14）。
      await call(app, local, 'inbox.resolve', { itemId: card.id, response: { optionId: 'allow' }, commandId: 'answer-1' });
      assert.equal(fake.sessions[0]?.received.filter((entry) => entry.startsWith('respond:')).length, 1);
      const twice = await refusal(call(app, local, 'inbox.resolve', { itemId: card.id, response: { optionId: 'deny' }, commandId: 'answer-2' }));
      assert.equal(twice.code, 'conflict', '换一个标识也答不了第二遍');
    } finally {
      await app.close();
    }
  });

  it('临时线程做完一轮不打扰人', async () => {
    const { app } = boot('rpc-inbox-temp');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const threadId = await scratchThread(app, local, 'c1');
      await call(app, local, 'thread.send', { threadId, text: '只是问问', clientMessageId: 'm1' });
      await waitFor(() => app.orchestrator.getThread(threadId)?.statusReason === 'turn:completed', '等这一轮结束');
      assert.deepEqual((await listingOf(app, local)).items, []);
    } finally {
      await app.close();
    }
  });
});

describe('作用域与访客限制（FR-RMT-06、10）', () => {
  it('访客链接只看得到被分享的那一个线程：别的线程的历史、标题、待办都不给看，也不能替人发消息', async () => {
    const { app } = boot('rpc-guest');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const shared = await scratchThread(app, local, 'shared');
      const secret = await scratchThread(app, local, 'secret');
      await call(app, local, 'thread.send', { threadId: secret, text: 'ask-permission', clientMessageId: 'm1' });
      await waitFor(() => app.orchestrator.getThread(secret)?.status === 'waiting', '等另一个线程的审批请求');

      for (const limited of [connect(['thread:write', 'terminal:operate']), connect(LOCAL_CONNECTION_SCOPES, shared)]) {
        const injected = await refusal(call(app, limited, 'thread.send', { threadId: shared, text: '引用', mentions: [secret] }));
        assert.equal(injected.code, 'permission_denied', '不能通过引用读取未授权线程');
      }
      const guest = connect(['thread:read'], shared);
      const own = (await call(app, guest, 'thread.history', { threadId: shared })) as RpcResult<'thread.history'>;
      assert.equal(own.events[0]?.payload.type, 'thread.created');
      assert.equal(((await call(app, guest, 'thread.subscribe', { threadId: shared })) as RpcResult<'thread.subscribe'>).events.length, own.events.length);
      assert.deepEqual(guest.followed, [shared], '可以订阅被分享的线程');

      assert.equal((await refusal(call(app, guest, 'thread.history', { threadId: secret }))).code, 'unauthorized');
      assert.equal((await refusal(call(app, guest, 'thread.get', { threadId: secret }))).code, 'unauthorized');
      assert.equal((await refusal(call(app, guest, 'thread.subscribe', { threadId: secret }))).code, 'unauthorized');
      assert.deepEqual(((await call(app, guest, 'thread.list')) as { threads: ThreadSummary[] }).threads.map((thread) => thread.id), [shared]);

      const inbox = await listingOf(app, guest);
      assert.deepEqual(inbox.items, [], '别的线程的待办不给看');
      assert.equal(inbox.summary.total, 0);
      assert.equal(inbox.summary.byKind.approval, 0, '数量上也不泄露');

      const write = await refusal(call(app, guest, 'thread.send', { threadId: shared, text: '替我发一句' }));
      assert.equal(write.code, 'permission_denied', '只读的访客不能发消息');
    } finally {
      await app.close();
    }
  });

  it('没接入的方法如实说没接入；作用域先核对；未知方法不冒充；参数不对就拒', async () => {
    const { app } = boot('rpc-honest');
    try {
      const local = connect(LOCAL_CONNECTION_SCOPES);
      const threadId = await scratchThread(app, local, 'c1');
      const full = connect(SCOPES);
      assert.equal((await refusal(call(app, full, 'workspace.create', { threadId, commandId: 'x' }))).code, 'not_implemented', '还没接入的方法不假装成功');
      const reader = connect(['thread:read']);
      assert.equal((await refusal(call(app, reader, 'git.push', { threadId, commandId: 'x' }))).code, 'permission_denied', '作用域不够时先说作用域');
      assert.equal((await refusal(call(app, full, 'no.such.method', {}))).code, 'method_not_found');
      for (const method of ['workspace.create']) {
        assert.equal(IMPLEMENTED_METHODS.includes(method), false, `hello 不该公布 ${method}`);
      }
      for (const method of ['onboarding.get', 'onboarding.scan', 'onboarding.firstMessage', 'change.get', 'git.worktrees', 'git.cleanupWorktree', 'git.stage', 'git.commit', 'git.publishPlan', 'git.push', 'git.createPr', 'settings.update', 'env.pair.create', 'session.open', 'session.revoke', 'guest.create']) {
        assert.equal(IMPLEMENTED_METHODS.includes(method), true, `配对与会话的方法应当已接入：${method}`);
      }

      assert.equal((await refusal(call(app, local, 'thread.send', { threadId, text: '' }))).code, 'invalid_params');
      assert.equal((await refusal(call(app, local, 'thread.setMode', { threadId, mode: 'no-such-mode' }))).code, 'invalid_params');
      assert.equal((await refusal(call(app, local, 'thread.get', { threadId: '不存在' }))).code, 'not_found');
      const readerWrite = await refusal(call(app, reader, 'thread.send', { threadId, text: '只读连接' }));
      assert.equal(readerWrite.code, 'permission_denied');
      assert.equal(
        (await refusal(call(app, connect(['thread:write']), 'thread.send', { threadId, text: '缺终端作用域' }))).code,
        'permission_denied',
        '往会话里写输入要单独的终端作用域',
      );
    } finally {
      await app.close();
    }
  });
});
