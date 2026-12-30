import assert from 'node:assert/strict';
import { chmodSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { git, makeRepo, openDb, scratch, write } from '../workspace/test-helpers.ts';
import { Permissions } from './index.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

interface Kit {
  dir: string;
  repo: string;
  db: ReturnType<typeof openDb>;
  permissions: Permissions;
  cleanup(): void;
}

function setup(): Kit {
  const s = scratch('hooks');
  const repo = makeRepo(s.dir);
  const db = openDb(s.dir);
  return { dir: s.dir, repo, db, permissions: new Permissions(db), cleanup: () => void (db.close(), s.cleanup()) };
}

const real = (path: string): string => realpathSync(path);

describe('Git hooks 的确认（FR-PRM-07）', () => {
  it('完全访问模式下推送不用确认；没有任何会触发的 hook 时也直接放行', () => {
    const t = setup();
    try {
      assert.deepEqual(t.permissions.listPushHooks(t.repo), []);
      assert.deepEqual(t.permissions.evaluatePush({ mode: 'supervised', branch: 'feat', hookFiles: [], canPresentConfirmation: false }), {
        type: 'allow',
        reason: 'no-hooks',
      });
      // security-allow(mode-candidate): 用例断言的是“完全访问是显式传入的测试取值，不是任何默认值”
      assert.deepEqual(t.permissions.evaluatePush({ mode: 'fullAccess', branch: 'feat', hookFiles: ['/x/pre-push'], canPresentConfirmation: false }), {
        type: 'allow',
        reason: 'full-access',
      });
    } finally {
      t.cleanup();
    }
  });

  it('非完全访问模式下，推送会触发 hook 时每次都要确认，写明分支与 hook 文件', () => {
    const t = setup();
    try {
      const hook = join(real(t.repo), '.git/hooks/pre-push');
      writeFileSync(hook, '#!/bin/sh\necho pushing\n');
      chmodSync(hook, 0o755);
      const files = t.permissions.listPushHooks(t.repo);
      assert.deepEqual(files, [hook]);

      const decision = t.permissions.evaluatePush({ mode: 'supervised', branch: 'feat/login', hookFiles: files, canPresentConfirmation: true });
      assert.deepEqual(decision, { type: 'confirm', branch: 'feat/login', hookFiles: [hook] });
      for (const mode of ['autoAcceptEdits', 'auto'] as const) {
        assert.equal(t.permissions.evaluatePush({ mode, branch: 'feat/login', hookFiles: files, canPresentConfirmation: true }).type, 'confirm', mode);
      }

      // 每次推送单独留痕；没有“以后都不问”
      const first = t.permissions.recordPushDecision({ threadId: 't1', mode: 'supervised', branch: 'feat/login', hookFiles: files, confirmed: true, actor: 'local' });
      const second = t.permissions.recordPushDecision({ threadId: 't1', mode: 'supervised', branch: 'feat/login', hookFiles: files, confirmed: false, actor: 'local' });
      assert.notEqual(first, second);
      const audit = t.permissions.audit('t1');
      assert.deepEqual(audit.map((entry) => entry.action), ['push-confirmed', 'push-rejected']);
      const detail = JSON.parse(audit[0]?.detail ?? '{}') as { branch: string; hooks: { file: string; sha256: string | null }[] };
      assert.equal(detail.branch, 'feat/login');
      assert.equal(detail.hooks[0]?.file, hook);
      assert.equal(detail.hooks[0]?.sha256, t.permissions.hookFingerprints(files)[0]?.sha256);
      // hook 文件改了，指纹就变了
      writeFileSync(hook, '#!/bin/sh\necho changed\n');
      assert.notEqual(t.permissions.hookFingerprints(files)[0]?.sha256, detail.hooks[0]?.sha256);
    } finally {
      t.cleanup();
    }
  });

  it('提供方没法把这次确认呈现给人时，拒绝这次推送，不跳过钩子', () => {
    const t = setup();
    try {
      const decision = t.permissions.evaluatePush({
        mode: 'supervised',
        branch: 'feat/login',
        hookFiles: ['/repo/.git/hooks/pre-push'],
        canPresentConfirmation: false,
      });
      assert.equal(decision.type, 'reject');
      if (decision.type === 'reject') {
        assert.equal(decision.code, 'provider-cannot-confirm');
        assert.match(decision.message, /feat\/login/);
        assert.match(decision.message, /pre-push/);
        assert.match(decision.message, /不会跳过钩子/);
      }
    } finally {
      t.cleanup();
    }
  });

  it('找出会触发的 hook：要有可执行位；.sample 不算；core.hooksPath 指到项目里的目录也算', () => {
    const t = setup();
    try {
      const hooks = join(real(t.repo), '.git/hooks');
      writeFileSync(join(hooks, 'pre-push.sample'), '#!/bin/sh\necho sample\n');
      chmodSync(join(hooks, 'pre-push.sample'), 0o755);
      assert.deepEqual(t.permissions.listPushHooks(t.repo), [], 'sample 不算');

      writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\necho hi\n');
      assert.deepEqual(t.permissions.listPushHooks(t.repo), [], '没有可执行位，git 不会运行它');
      chmodSync(join(hooks, 'pre-push'), 0o755);
      assert.equal(t.permissions.listPushHooks(t.repo).length, 1);

      // 项目自带的 hooks 目录（husky 那一类）
      const projectHooks = join(t.repo, '.githooks');
      write(join(projectHooks, 'pre-push'), '#!/bin/sh\necho project\n');
      chmodSync(join(projectHooks, 'pre-push'), 0o755);
      git(t.repo, ['config', 'core.hooksPath', '.githooks']);
      assert.deepEqual(t.permissions.listPushHooks(t.repo), [real(join(projectHooks, 'pre-push'))]);
    } finally {
      t.cleanup();
    }
  });
});
