import assert from 'node:assert/strict';
import type { PermissionMode } from '@marina/contracts';
import { describe, it } from 'node:test';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import type { ApprovalCard, Decision, IncomingRequest, RespondResult } from './engine.ts';
import { Permissions } from './index.ts';

interface Kit {
  dir: string;
  db: ReturnType<typeof openDb>;
  permissions: Permissions;
  now(): number;
  advance(ms: number): void;
  cleanup(): void;
}

function setup(): Kit {
  const s = scratch('perm');
  const db = openDb(s.dir);
  let clock = 10_000;
  const kit: Kit = {
    dir: s.dir,
    db,
    permissions: null as unknown as Permissions,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  kit.permissions = new Permissions(db, { now: kit.now });
  return kit;
}

const ALLOW_DENY = [
  { id: 'allow', label: 'Yes' },
  { id: 'deny', label: 'No' },
];

type PartialRequest = Partial<IncomingRequest> & { requestId: string };

/** t1 上的智能体发来一条请求。 */
const ask = (kit: Kit, request: PartialRequest, mode: PermissionMode = 'supervised'): Decision =>
  kit.permissions.onRequest({ threadId: 't1', summary: '运行测试', options: ALLOW_DENY, ...request }, { mode });

function card(decision: Decision): ApprovalCard {
  assert.equal(decision.type, 'ask-human', JSON.stringify(decision));
  if (decision.type !== 'ask-human') throw new Error('走不到这里');
  return decision.card;
}

function refused(result: RespondResult): Extract<RespondResult, { ok: false }> {
  assert.equal(result.ok, false, JSON.stringify(result));
  return result as Extract<RespondResult, { ok: false }>;
}

describe('审批请求的裁决（FR-PRM-01、03、04、05；FR-SEC-15）', () => {
  it('FR-INB-03 保留命令中的空参数与空格，程序名和文件名仍然必须有内容', () => {
    const kit = setup();
    try {
      const command = ['npm', 'test', '--', '--name', '中文 示例', ''];
      const paths = ['src/示例 文件.ts'];
      const shown = card(ask(kit, { requestId: 'args', kind: 'command', detail: { command, paths } }));
      assert.deepEqual(shown.command, command);
      assert.deepEqual(kit.permissions.approvalDetails('t1', 'args'), { command, paths, agentName: null });
      const invalid = card(ask(kit, { requestId: 'empty', detail: { command: ['', 'arg'], paths: ['src/a', ''] } }));
      assert.equal(invalid.command, null);
      assert.equal(invalid.paths, null);
      const nul = card(ask(kit, { requestId: 'nul', detail: { command: ['npm', 'arg\0'] } }));
      assert.equal(nul.command, null);
    } finally { kit.cleanup(); }
  });

  it('FR-PRM-01、FR-INB-03 监督模式下，执行命令和修改文件都要人批准；审批卡写明要执行的命令或要写入的文件', () => {
    const kit = setup();
    try {
      const shown = card(ask(kit, { requestId: 'r1', kind: 'command', detail: { command: ['rm', '-rf', 'dist'] } }));
      assert.deepEqual(
        {
          kind: shown.kind,
          command: shown.command,
          paths: shown.paths,
          agentName: shown.agentName,
          modeAtRequest: shown.modeAtRequest,
          canReject: shown.canReject,
          canReplyWithText: shown.canReplyWithText,
        },
        { kind: 'command', command: ['rm', '-rf', 'dist'], paths: null, agentName: null, modeAtRequest: 'supervised', canReject: true, canReplyWithText: true },
      );
      assert.equal(ask(kit, { requestId: 'r2', kind: 'fileEdit', detail: { paths: ['src/a.ts'] } }).type, 'ask-human');
      assert.equal(ask(kit, { requestId: 'r3' }).type, 'ask-human', '没说明类型的请求一律问人');
      assert.equal(kit.permissions.openCards('t1').length, 3);
      assert.deepEqual(kit.permissions.openCards('t2'), []);
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-01 自动接受编辑：只有文件修改自动放行，执行命令仍然问人；不知道该答哪个选项时不替人答复', () => {
    const kit = setup();
    try {
      const outcomes: Record<string, 'allow' | 'deny'> = { allow: 'allow', deny: 'deny' };
      const edit = ask(kit, { requestId: 'r1', kind: 'fileEdit', optionOutcomes: outcomes }, 'autoAcceptEdits');
      assert.equal(edit.type, 'auto-allow', JSON.stringify(edit));
      if (edit.type === 'auto-allow') assert.deepEqual(edit.answer, { optionId: 'allow' }, '告诉编排器该用哪个选项答复');
      assert.equal(ask(kit, { requestId: 'r2', kind: 'command', optionOutcomes: outcomes }, 'autoAcceptEdits').type, 'ask-human');
      assert.equal(ask(kit, { requestId: 'r3', optionOutcomes: outcomes }, 'autoAcceptEdits').type, 'ask-human', '类型不明的请求不自动放行');
      assert.equal(ask(kit, { requestId: 'r4', kind: 'fileEdit' }, 'autoAcceptEdits').type, 'ask-human', '提供方没说哪个选项是放行，照样问人');
      assert.deepEqual(
        kit.permissions.audit('t1').map((entry) => [entry.requestId, entry.action, entry.actorKind]),
        [
          ['r1', 'requested', 'system'],
          ['r1', 'auto-allowed', 'policy'],
          ['r2', 'requested', 'system'],
          ['r3', 'requested', 'system'],
          ['r4', 'requested', 'system'],
        ],
      );
      // 自动放行过的请求，人再去答复会被如实告知；同一条请求再到也不会再放行一次
      assert.equal(refused(kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'deny' } })).code, 'already-answered');
      assert.deepEqual(ask(kit, { requestId: 'r1', kind: 'fileEdit', optionOutcomes: outcomes }, 'autoAcceptEdits'), {
        type: 'closed',
        status: 'answered',
        outcome: 'approved',
      });
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-01 auto 与 fullAccess 由提供方把关；它仍然来问的，Ruddan 照样问人，不替人应答', () => {
    const kit = setup();
    try {
      for (const mode of ['auto', 'fullAccess'] as const) {
        for (const kind of ['command', 'fileEdit', 'other'] as const) {
          assert.equal(ask(kit, { requestId: `${mode}:${kind}`, kind }, mode).type, 'ask-human', `${mode} + ${kind}`);
        }
      }
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-03 提供方的选项与选项 ID 原样透传；不在选项里的 ID 答不了，选项看不出放行还是拒绝时不猜', () => {
    const kit = setup();
    try {
      const options = [
        { id: 'tool_use_id-7', label: '原始标签 A' },
        { id: 'opt-2', label: '原始标签 B' },
      ];
      const shown = card(ask(kit, { requestId: 'r1', options }));
      assert.deepEqual(shown.options, options, '逐字不改');

      // 提供方没说每个选项是放行还是拒绝：照实记成“选了某个选项”，不猜
      const picked = kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'opt-2' }, actor: 'local' });
      assert.ok(picked.ok, JSON.stringify(picked));
      if (picked.ok) {
        assert.equal(picked.outcome, 'option');
        assert.deepEqual(picked.answer, { optionId: 'opt-2' });
      }

      const before = kit.permissions.audit('t1').length;
      assert.equal(refused(kit.permissions.respond({ threadId: 't1', requestId: 'r2', answer: { optionId: 'allow' } })).code, 'not-found');
      assert.equal(kit.permissions.audit('t1').length, before, '被拒绝的答复不留“已处理”的痕迹');

      // 另一条请求带上了选项含义：放行与拒绝如实记下
      ask(kit, {
        requestId: 'r3',
        options: [
          { id: 'yes', label: '允许' },
          { id: 'no', label: '拒绝' },
        ],
        optionOutcomes: { yes: 'allow', no: 'deny' },
      });
      const forged = refused(kit.permissions.respond({ threadId: 't1', requestId: 'r3', answer: { optionId: 'YES' } }));
      assert.equal(forged.code, 'unknown-option', '大小写不同也是另一个 ID');
      const approved = kit.permissions.respond({ threadId: 't1', requestId: 'r3', answer: { optionId: 'yes' }, actor: 'device:phone' });
      assert.ok(approved.ok && approved.outcome === 'approved', JSON.stringify(approved));
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-05 直接输入文字等价于“拒绝并给出反馈”，原样交还给智能体；提供方没给拒绝项时也能这样拒绝', () => {
    const kit = setup();
    try {
      const shown = card(ask(kit, { requestId: 'r1', options: [{ id: 'ok', label: '好的' }] }));
      assert.equal(shown.canReject, true);
      const text = '别删数据库，改成软删除';
      const result = kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { text }, actor: 'device:phone' });
      assert.ok(result.ok, JSON.stringify(result));
      if (result.ok) {
        assert.equal(result.outcome, 'denied');
        assert.deepEqual(result.answer, { text }, '反馈原样交还，不改写');
      }
      assert.equal(kit.permissions.openCards('t1').length, 0);
      assert.deepEqual(
        kit.permissions.audit('t1').at(-1)?.detail,
        text,
        '反馈内容留在留痕里，线程内可查',
      );
    } finally {
      kit.cleanup();
    }
  });

  it('重复答复被拒绝：同一条审批只生效一次', () => {
    const kit = setup();
    try {
      ask(kit, { requestId: 'r1' });
      const first = kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'allow' }, actor: 'local' });
      assert.ok(first.ok, JSON.stringify(first));
      kit.advance(1000);
      const second = refused(kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'deny' }, actor: 'device:phone' }));
      assert.equal(second.code, 'already-answered');
      const third = refused(kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { text: '等等' }, actor: 'local' }));
      assert.equal(third.code, 'already-answered');
      const audit = kit.permissions.audit('t1');
      assert.deepEqual(
        audit.map((entry) => [entry.action, entry.actor, entry.optionId]),
        [
          ['requested', null, null],
          ['answered-option', 'local', 'allow'],
        ],
        '第二次、第三次答复没有生效，也不留“已处理”的痕迹',
      );
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-04 子智能体的审批请求带着它的名字，出现在父线程里', () => {
    const kit = setup();
    try {
      const shown = card(ask(kit, { requestId: 'sub-1', kind: 'command', agentName: 'reviewer-bot', detail: { command: ['npm', 'test'] } }));
      assert.equal(shown.agentName, 'reviewer-bot');
      assert.equal(shown.threadId, 't1', '出现在发起它的父线程里');
      assert.equal(kit.permissions.audit('t1')[0]?.agentName, 'reviewer-bot');
      assert.deepEqual(kit.permissions.approvalDetails('t1', 'sub-1'), { command: ['npm', 'test'], paths: null, agentName: 'reviewer-bot' });
      assert.equal(kit.permissions.approvalDetails('t1', 'nope'), null);
    } finally {
      kit.cleanup();
    }
  });

  it('FR-SEC-15 每个审批都有留痕：谁、何时、批准还是拒绝、哪个请求、当时哪一档模式', () => {
    const kit = setup();
    try {
      ask(kit, { requestId: 'r1', kind: 'command' });
      kit.advance(500);
      kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'allow' }, actor: 'device:phone' });
      kit.advance(500);
      ask(kit, { requestId: 'r2', kind: 'fileEdit' });
      kit.advance(500);
      kit.permissions.respond({ threadId: 't1', requestId: 'r2', answer: { text: '不要动这个文件' }, actor: 'local' });

      const audit = kit.permissions.audit('t1');
      assert.deepEqual(
        audit.map((entry) => [entry.requestId, entry.action, entry.actorKind, entry.actor, entry.optionId, entry.mode, entry.at]),
        [
          ['r1', 'requested', 'system', null, null, 'supervised', 10_000],
          ['r1', 'answered-option', 'user', 'device:phone', 'allow', 'supervised', 10_500],
          ['r2', 'requested', 'system', null, null, 'supervised', 11_000],
          ['r2', 'denied', 'user', 'local', null, 'supervised', 11_500],
        ],
      );
      assert.deepEqual(kit.permissions.audit('t2'), []);

      // 留痕落在数据库里，重新打开也还在
      kit.db.close();
      kit.db = openDb(kit.dir);
      const reopened = new Permissions(kit.db);
      assert.equal(reopened.audit('t1').length, 4);
    } finally {
      kit.cleanup();
    }
  });

  it('会话结束或线程归档时，没人答的请求如实记成作废；之后同一条请求再到也不会复活', () => {
    const kit = setup();
    try {
      ask(kit, { requestId: 'r1' });
      ask(kit, { requestId: 'r2' });
      assert.equal(kit.permissions.cancelOpen('t1', '会话已结束'), 2);
      assert.equal(kit.permissions.cancelOpen('t1', '会话已结束'), 0);
      assert.deepEqual(kit.permissions.openCards('t1'), []);
      assert.equal(kit.permissions.audit('t1').at(-1)?.action, 'cancelled');
      assert.equal(kit.permissions.audit('t1').at(-1)?.actor, '会话已结束');
      assert.deepEqual(ask(kit, { requestId: 'r1' }), { type: 'closed', status: 'cancelled', outcome: null });
    } finally {
      kit.cleanup();
    }
  });

  it('同一条请求重复到达只记一次，返回先前的裁决', () => {
    const kit = setup();
    try {
      const first = ask(kit, { requestId: 'r1' });
      const again = ask(kit, { requestId: 'r1' });
      assert.equal(again.type, 'ask-human');
      assert.deepEqual(again, first);
      assert.equal(kit.permissions.openCards('t1').length, 1);
      kit.permissions.respond({ threadId: 't1', requestId: 'r1', answer: { optionId: 'allow' }, actor: 'local' });
      assert.deepEqual(ask(kit, { requestId: 'r1' }), { type: 'closed', status: 'answered', outcome: 'option' });
      assert.equal(kit.permissions.audit('t1').filter((entry) => entry.action === 'requested').length, 1);
    } finally {
      kit.cleanup();
    }
  });

  it('不合法的请求被忽略，不生成审批卡', () => {
    const kit = setup();
    try {
      const ignored = (decision: Decision): void => assert.equal(decision.type, 'ignored', JSON.stringify(decision));
      ignored(ask(kit, { requestId: '' }));
      ignored(ask(kit, { requestId: 'a\0b' }));
      ignored(ask(kit, { requestId: 'r', summary: '' }));
      ignored(ask(kit, { requestId: 'r', options: 'yes' as unknown as IncomingRequest['options'] }));
      ignored(ask(kit, { requestId: 'r', options: [{ id: '', label: 'x' }] }));
      ignored(ask(kit, { requestId: 'r', options: Array.from({ length: 33 }, (_, i) => ({ id: `o${i}`, label: 'x' })) }));
      assert.deepEqual(kit.permissions.openCards('t1'), []);
      assert.deepEqual(kit.permissions.audit('t1'), []);
    } finally {
      kit.cleanup();
    }
  });

  it('FR-PRM-08 从宽到严立刻生效；从严到宽不追认已经挂着等人答的请求', () => {
    const kit = setup();
    const all = { permissionModes: ['supervised', 'autoAcceptEdits', 'auto', 'fullAccess'] as const };
    try {
      kit.permissions.setThreadMode('t1', 'autoAcceptEdits', all, 'local');
      assert.equal(
        ask(kit, { requestId: 'r1', kind: 'fileEdit', optionOutcomes: { allow: 'allow', deny: 'deny' } }, 'autoAcceptEdits').type,
        'auto-allow',
      );
      // 收紧：之后的文件修改立刻要人批准
      kit.permissions.setThreadMode('t1', 'supervised', all, 'local');
      assert.equal(ask(kit, { requestId: 'r2', kind: 'fileEdit' }, 'supervised').type, 'ask-human');

      // 放宽：r2 还挂着等人答，不会因为放宽就被自动放行
      const widened = kit.permissions.setThreadMode('t1', 'fullAccess', all, 'local');
      assert.ok(widened.ok && widened.widened, JSON.stringify(widened));
      assert.equal(kit.permissions.openCards('t1').map((item) => item.requestId).join(','), 'r2');
      assert.equal(kit.permissions.openCards('t1')[0]?.modeAtRequest, 'supervised', '审批卡上仍是提出时的模式');
      assert.deepEqual(
        kit.permissions.audit('t1').filter((entry) => entry.requestId === 'r2').map((entry) => entry.action),
        ['requested'],
        '没有任何自动放行的记录',
      );
      // 人仍然可以答复它
      assert.equal(kit.permissions.respond({ threadId: 't1', requestId: 'r2', answer: { optionId: 'deny' } }).ok, true);
    } finally {
      kit.cleanup();
    }
  });
});
