import assert from 'node:assert/strict';
import { realpathSync, rmSync, symlinkSync } from 'node:fs';
import type { PermissionMode } from '@marina/contracts';
import { describe, it } from 'node:test';
import { openDb, scratch } from '../workspace/test-helpers.ts';
import { listAudit } from './audit.ts';
import {
  CONFIRMATION_TTL_MS,
  DEFAULT_MODE,
  isWiderThan,
  MODE_ORDER,
  modesFor,
  projectDefault,
  requestDefaultChange,
  confirmDefaultChange,
  resolveMode,
  setThreadMode,
  threadMode,
  userDefault,
  type Capabilities,
  type ModeResolution,
} from './modes.ts';
import { PERMISSIONS_SCHEMA } from './schema.ts';

const caps = (...permissionModes: PermissionMode[]): Capabilities => ({ permissionModes });
const ALL = caps('supervised', 'autoAcceptEdits', 'auto', 'fullAccess');

interface Kit {
  dir: string;
  db: ReturnType<typeof openDb>;
  cleanup(): void;
}

function setup(): Kit {
  const s = scratch('modes');
  const db = openDb(s.dir);
  db.ensureSchema('permissions', PERMISSIONS_SCHEMA);
  return { dir: s.dir, db, cleanup: () => void (db.close(), s.cleanup()) };
}

function ok(resolution: ModeResolution): { mode: PermissionMode; source: string } {
  assert.ok(resolution.ok, JSON.stringify(resolution));
  if (!resolution.ok) throw new Error('走不到这里');
  return { mode: resolution.mode, source: resolution.source };
}

describe('运行模式（FR-PRM-01、02、06、08）', () => {
  it('FR-PRM-01 只展示提供方真正支持的模式，按从严到宽；重复的、不认识的都丢掉', () => {
    assert.deepEqual(modesFor(caps('fullAccess', 'supervised', 'fullAccess')), ['supervised', 'fullAccess']);
    assert.deepEqual(modesFor(ALL), [...MODE_ORDER]);
    // security-allow(skip-permissions): 用例断言的是“不认识的模式名被丢弃、回落到监督”，不是在预填参数
    assert.deepEqual(modesFor(caps('bypassPermissions' as PermissionMode, 'dangerously-skip' as PermissionMode)), ['supervised']);
    assert.equal(isWiderThan('fullAccess', 'supervised'), true);
    assert.equal(isWiderThan('autoAcceptEdits', 'auto'), false);
    assert.equal(isWiderThan('auto', 'auto'), false);
  });

  it('FR-PRM-06 一档都不提供的提供方回落到“监督”', () => {
    assert.deepEqual(modesFor(caps()), ['supervised']);
    assert.deepEqual(ok(resolveMode({ capabilities: caps(), userDefault: 'fullAccess' })), { mode: 'supervised', source: 'builtin' });
  });

  it('FR-PRM-02 新线程默认“监督”；提供方不支持的模式绝不顶替', () => {
    assert.deepEqual(ok(resolveMode({ capabilities: caps('supervised', 'fullAccess') })), { mode: 'supervised', source: 'builtin' });
    // security-allow(mode-candidate): 用例断言的是“用户经二次确认改过的默认值才生效”，不是内置默认值
    assert.deepEqual(ok(resolveMode({ capabilities: ALL, userDefault: 'auto' })), { mode: 'auto', source: 'user' });
    assert.deepEqual(ok(resolveMode({ capabilities: ALL, userDefault: 'auto', projectDefault: 'autoAcceptEdits' })), {
      mode: 'autoAcceptEdits',
      source: 'project',
    });
    // 用户默认的那一档这个提供方不支持：回到“监督”，不悄悄换成别的
    assert.deepEqual(ok(resolveMode({ capabilities: caps('supervised', 'fullAccess'), userDefault: 'auto' })), { mode: 'supervised', source: 'builtin' });
    // 明确选了不支持的：如实拒绝
    const picked: ModeResolution = resolveMode({ requested: 'auto', capabilities: caps('supervised') });
    assert.equal(picked.ok, false);
    if (!picked.ok) {
      assert.equal(picked.code, 'mode-not-supported');
      assert.deepEqual(picked.supported, ['supervised']);
    }
    // security-allow(mode-candidate): 用例断言的是“建线程时明确选的模式”，不是默认值
    assert.deepEqual(ok(resolveMode({ requested: 'fullAccess', capabilities: caps('supervised', 'fullAccess') })), { mode: 'fullAccess', source: 'thread' });
    // 提供方连“监督”都不支持：不替人选，要人明确选一档
    const noSupervised: ModeResolution = resolveMode({ capabilities: caps('fullAccess') });
    assert.equal(noSupervised.ok, false);
    if (!noSupervised.ok) assert.equal(noSupervised.code, 'default-not-supported');
  });

  it('FR-PRM-02 改默认模式要二次确认：确认时要复述同一档；过期的、用过的、说错的都不算', () => {
    const t = setup();
    try {
      assert.equal(userDefault(t.db), null, '没改过就是“监督”');
      const pending = requestDefaultChange(t.db, { scope: 'env', to: 'fullAccess', at: 1000 });
      assert.equal(pending.from, null);
      assert.equal(pending.expiresAt, 1000 + CONFIRMATION_TTL_MS);
      assert.equal(userDefault(t.db), null, '第一步之后不生效');

      const wrong = confirmDefaultChange(t.db, pending.nonce, { to: 'auto', at: 1500 });
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.code, 'mismatch');
      assert.equal(userDefault(t.db), null);

      const confirmed = confirmDefaultChange(t.db, pending.nonce, { to: 'fullAccess', at: 1500 });
      assert.ok(confirmed.ok, JSON.stringify(confirmed));
      assert.equal(userDefault(t.db), 'fullAccess');
      assert.equal(pendingDefaultIsGone(t, pending.nonce), true);

      const reused = confirmDefaultChange(t.db, pending.nonce, { to: 'fullAccess', at: 1600 });
      assert.equal(reused.ok, false);
      if (!reused.ok) assert.equal(reused.code, 'not-found');

      // 过期作废，原来的默认值不变
      const late = requestDefaultChange(t.db, { scope: 'env', to: 'auto', at: 0 });
      const expired = confirmDefaultChange(t.db, late.nonce, { to: 'auto', at: CONFIRMATION_TTL_MS });
      assert.equal(expired.ok, false);
      if (!expired.ok) assert.equal(expired.code, 'expired');
      assert.equal(userDefault(t.db), 'fullAccess');

      // 从宽改回严也要走同样的两步；from 记下原来的那一档
      const back = requestDefaultChange(t.db, { scope: 'env', to: DEFAULT_MODE, at: 2000 });
      assert.equal(back.from, 'fullAccess');
      assert.ok(confirmDefaultChange(t.db, back.nonce, { to: 'supervised', at: 2100 }).ok);
      assert.equal(userDefault(t.db), 'supervised');

      // 项目级默认值
      const project = requestDefaultChange(t.db, { scope: 'project', projectRoot: '/proj/a', to: 'autoAcceptEdits', at: 3000 });
      assert.ok(confirmDefaultChange(t.db, project.nonce, { to: 'autoAcceptEdits', at: 3100 }).ok);
      assert.equal(projectDefault(t.db, '/proj/a'), 'autoAcceptEdits');
      assert.equal(projectDefault(t.db, '/proj/b'), null, '别的项目不受影响');
      assert.throws(() => requestDefaultChange(t.db, { scope: 'project', to: 'auto', at: 1 }), RangeError);
      assert.throws(() => requestDefaultChange(t.db, { scope: 'env', to: 'nope' as PermissionMode, at: 1 }), RangeError);
    } finally {
      t.cleanup();
    }
  });

  it('FR-PRM-02 项目级默认模式按项目的真实路径存：用别名路径确认的，按真实路径查也生效，别的项目不沾光', () => {
    const t = setup();
    const alias = `${t.dir}-alias`;
    try {
      const real = realpathSync(t.dir);
      symlinkSync(real, alias, 'dir');

      const pending = requestDefaultChange(t.db, { scope: 'project', projectRoot: `${alias}/`, to: 'autoAcceptEdits', at: 1000 });
      assert.equal(pending.projectRoot, real, '待确认的记录里存的是规范路径');
      assert.ok(confirmDefaultChange(t.db, pending.nonce, { to: 'autoAcceptEdits', at: 1500 }).ok);

      assert.equal(projectDefault(t.db, real), 'autoAcceptEdits');
      assert.equal(projectDefault(t.db, t.dir), 'autoAcceptEdits', '临时目录本身的写法');
      assert.equal(projectDefault(t.db, `${real}/`), 'autoAcceptEdits', '尾斜杠');
      assert.equal(projectDefault(t.db, `${real}-other`), null, '真实路径不同就是别的项目');

      // 用另一种写法再改一次：from 读得到刚才那一档，改的还是同一份。
      const again = requestDefaultChange(t.db, { scope: 'project', projectRoot: t.dir, to: 'supervised', at: 2000 });
      assert.equal(again.from, 'autoAcceptEdits');
      assert.ok(confirmDefaultChange(t.db, again.nonce, { to: 'supervised', at: 2100 }).ok);
      assert.equal(projectDefault(t.db, alias), 'supervised');
    } finally {
      rmSync(alias, { recursive: true, force: true });
      t.cleanup();
    }
  });

  it('FR-PRM-08 线程的模式：不支持的档拒绝切换；每切一次记一次，宽严方向算得对', () => {
    const t = setup();
    try {
      assert.equal(threadMode(t.db, 't1'), null);
      const first = setThreadMode(t.db, { threadId: 't1', to: 'autoAcceptEdits', capabilities: ALL, at: 1, actor: 'local' });
      assert.deepEqual(first, { ok: true, from: null, to: 'autoAcceptEdits', widened: false, changeSeq: 0 });
      const widened = setThreadMode(t.db, { threadId: 't1', to: 'fullAccess', capabilities: ALL, at: 2, actor: 'device:phone' });
      assert.deepEqual(widened, { ok: true, from: 'autoAcceptEdits', to: 'fullAccess', widened: true, changeSeq: 1 });
      const narrowed = setThreadMode(t.db, { threadId: 't1', to: 'supervised', capabilities: ALL, at: 3, actor: 'local' });
      assert.deepEqual(narrowed, { ok: true, from: 'fullAccess', to: 'supervised', widened: false, changeSeq: 2 });
      assert.deepEqual(threadMode(t.db, 't1'), { mode: 'supervised', changedAt: 3, changeSeq: 2 });

      const refused = setThreadMode(t.db, { threadId: 't1', to: 'auto', capabilities: caps('supervised'), at: 4, actor: null });
      assert.equal(refused.ok, false);
      assert.equal(threadMode(t.db, 't1')?.mode, 'supervised', '拒绝切换后保持原样');

      assert.deepEqual(
        listAudit(t.db, 't1').map((entry) => [entry.action, entry.actor, entry.detail]),
        [
          ['mode-set', 'local', null],
          ['mode-changed', 'device:phone', '自动接受编辑 → 完全访问'],
          ['mode-changed', 'local', '完全访问 → 监督'],
        ],
      );
    } finally {
      t.cleanup();
    }
  });
});

function pendingDefaultIsGone(t: Kit, nonce: string): boolean {
  return t.db.raw.prepare('SELECT 1 FROM permission_default_changes WHERE nonce = ?').get(nonce) === undefined;
}
