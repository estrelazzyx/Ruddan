import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CHECKPOINT_REF_PREFIX, Checkpoints, type CaptureResult, type Checkpoint, type RollbackResult } from './checkpoints.ts';
import { WORKSPACE_SCHEMA } from './schema.ts';
import { git, makeRepo, openDb, scratch, status, write } from './test-helpers.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const read = (file: string): string => readFileSync(file, 'utf8');
const log = (repo: string): string[] => git(repo, ['log', '--oneline']).trim().split('\n');
const branches = (repo: string): string[] =>
  git(repo, ['branch', '--list'])
    .trim()
    .split('\n')
    .map((line) => line.replace(/^\*?\s*/, ''))
    .filter((line) => line !== '');
const treeFiles = (repo: string, commit: string): string[] =>
  git(repo, ['ls-tree', '-r', '--name-only', commit]).trim().split('\n');

/** 断言真的存下了检查点，并取出来。 */
function captured(result: CaptureResult): Checkpoint {
  assert.ok(result.ok && !result.skipped, JSON.stringify(result));
  if (!result.ok || result.skipped) throw new Error('走不到这里');
  return result.checkpoint;
}

/** 断言被拒绝，并取出原因代码。 */
function refused<T extends { ok: boolean }>(result: T): T & { ok: false } {
  assert.equal(result.ok, false, JSON.stringify(result));
  return result as T & { ok: false };
}

interface Kit {
  dir: string;
  repo: string;
  db: ReturnType<typeof openDb>;
  store: Checkpoints;
  cleanup(): void;
}

function setup(): Kit {
  const s = scratch('cp');
  const db = openDb(s.dir);
  db.ensureSchema('workspace', WORKSPACE_SCHEMA);
  // cleanup 关的是 kit.db 而不是局部变量：有的测试会关掉再重新打开数据库。
  const kit: Kit = {
    dir: s.dir,
    repo: makeRepo(s.dir),
    db,
    store: new Checkpoints(db),
    cleanup: () => void (kit.db.close(), s.cleanup()),
  };
  return kit;
}

describe('检查点（FR-WS-05、06、07）', () => {
  it('FR-WS-05 回合结束后存成隐藏引用：git log 看不到新提交，分支、暂存区和 git status 都没变', () => {
    const t = setup();
    try {
      // 线程改了 3 个文件：改一个、删一个、新增一个；另外往被忽略的目录里写了东西。
      write(join(t.repo, 'src/a.js'), 'console.log(2)\n');
      rmSync(join(t.repo, 'README.md'));
      write(join(t.repo, 'src/new.js'), 'new\n');
      write(join(t.repo, 'node_modules/dep/index.js'), 'dep\n');
      const before = status(t.repo);

      const checkpoint = captured(t.store.capture('t1', t.repo));

      assert.equal(checkpoint.seq, 1);
      assert.equal(checkpoint.filesChanged, 3);
      assert.equal(checkpoint.headCommit, git(t.repo, ['rev-parse', 'HEAD']).trim());
      assert.equal(log(t.repo).length, 1, '用户分支上没有新提交');
      assert.deepEqual(branches(t.repo), ['main'], '没有新分支');
      assert.equal(status(t.repo), before, 'git status 与存之前一样');
      assert.equal(git(t.repo, ['diff', '--cached', '--name-only']).trim(), '', '用户自己的暂存区没被碰');
      assert.deepEqual(treeFiles(t.repo, checkpoint.commit), ['.gitignore', 'src/a.js', 'src/new.js'], '被忽略的目录不进检查点');
      assert.equal(
        git(t.repo, ['for-each-ref', '--format=%(refname) %(objectname)', CHECKPOINT_REF_PREFIX]).trim(),
        `${CHECKPOINT_REF_PREFIX}/t1/1 ${checkpoint.commit}`,
      );
    } finally {
      t.cleanup();
    }
  });

  it('相对用户分支没有任何变化时不存，免得出一串空检查点', () => {
    const t = setup();
    try {
      const clean = t.store.capture('t1', t.repo);
      assert.ok(clean.ok && clean.skipped, JSON.stringify(clean));
      assert.deepEqual(t.store.list('t1', t.repo), []);
      // 被忽略的目录里多了文件也算“没变化”
      write(join(t.repo, 'node_modules/dep/index.js'), 'dep\n');
      const ignored = t.store.capture('t1', t.repo);
      assert.ok(ignored.ok && ignored.skipped, JSON.stringify(ignored));
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-06 回滚后文件恢复原样，回滚前的状态另存一份，用户分支上始终没有新提交', () => {
    const t = setup();
    try {
      write(join(t.repo, 'src/a.js'), 'console.log(2)\n');
      rmSync(join(t.repo, 'README.md'));
      write(join(t.repo, 'src/new.js'), 'new\n');
      const first = captured(t.store.capture('t1', t.repo));

      // 之后线程又改了：再改一个、多了一个文件、多了一层目录、还暂存了一个文件。
      write(join(t.repo, 'src/a.js'), 'console.log(3)\n');
      write(join(t.repo, 'stray.txt'), 'stray\n');
      write(join(t.repo, 'src/extra/deep.txt'), 'deep\n');
      write(join(t.repo, 'staged.txt'), 'staged\n');
      git(t.repo, ['add', 'staged.txt']);

      const result = t.store.rollback('t1', t.repo, 1, { providerCanRollback: true, shared: true, allowShared: true });

      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(read(join(t.repo, 'src/a.js')), 'console.log(2)\n');
      assert.equal(existsSync(join(t.repo, 'README.md')), false, '检查点里已经删掉的文件，回滚后仍然没有');
      assert.equal(read(join(t.repo, 'src/new.js')), 'new\n');
      assert.equal(existsSync(join(t.repo, 'stray.txt')), false, '检查点之后多出来的文件被移除');
      assert.equal(existsSync(join(t.repo, 'staged.txt')), false);
      assert.equal(existsSync(join(t.repo, 'src/extra')), false, '空出来的目录被清掉');
      assert.equal(git(t.repo, ['rev-parse', 'HEAD']).trim(), first.headCommit, '用户分支没有动');
      assert.equal(log(t.repo).length, 1);
      // 暂存区与工作树、检查点对齐：git status 里看到的就是“当前状态相对用户分支的差异”
      assert.equal(status(t.repo).trim(), 'D  README.md\nM  src/a.js\nA  src/new.js');

      const list = t.store.list('t1', t.repo);
      assert.equal(list.length, 2);
      assert.equal(list[1]?.label, 'rollback-backup:1');
      assert.equal(result.ok && result.backup.seq, 2);

      // 回滚前的状态也存成了检查点，所以回滚本身可以再回滚
      const back = t.store.rollback('t1', t.repo, 2, { providerCanRollback: true, shared: true, allowShared: true });
      assert.ok(back.ok, JSON.stringify(back));
      assert.equal(read(join(t.repo, 'src/a.js')), 'console.log(3)\n');
      assert.equal(read(join(t.repo, 'stray.txt')), 'stray\n');
      assert.equal(existsSync(join(t.repo, 'README.md')), false);
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-06 回滚到备份可找回只在暂存区存在的版本，保留工作区的第二次编辑', () => {
    const t = setup();
    try {
      const file = join(t.repo, 'src/a.js');
      write(file, '目标版本');
      captured(t.store.capture('t1', t.repo));
      write(file, '单独暂存的版本');
      git(t.repo, ['add', 'src/a.js']);
      write(file, '后来又编辑的版本');
      const options = { providerCanRollback: true, shared: false };
      const result = t.store.rollback('t1', t.repo, 1, options);
      assert.ok(result.ok, JSON.stringify(result));
      assert.ok(result.backup.indexTree);
      assert.equal(read(file), '目标版本');
      const restored = t.store.rollback('t1', t.repo, result.backup.seq, options);
      assert.ok(restored.ok, JSON.stringify(restored));
      assert.equal(git(t.repo, ['show', ':src/a.js']), '单独暂存的版本');
      assert.equal(read(file), '后来又编辑的版本');
      assert.equal(log(t.repo).length, 1);
    } finally { t.cleanup(); }
  });

  it('FR-WS-05 索引元数据相同时仍捕获连续等长编辑，不依赖时间戳变化', () => {
    const t = setup();
    try {
      for (const n of [2, 3, 4, 5]) {
        const text = 'console.log(' + n + ')\n';
        write(join(t.repo, 'src/a.js'), text);
        const cp = captured(t.store.capture('t1', t.repo));
        assert.equal(git(t.repo, ['show', cp.commit + ':src/a.js']), text);
      }
      assert.equal(git(t.repo, ['show', ':src/a.js']), 'console.log(1)\n');
    } finally { t.cleanup(); }
  });

  it('FR-WS-06 强制暂存后继续编辑的文件，回滚再恢复备份时保留两个版本，不带入未跟踪的忽略文件', () => {
    const t = setup();
    try {
      const file = join(t.repo, 'build', 'report.txt');
      const ignored = join(t.repo, 'build', 'other.txt');
      write(file, '原始内容');
      captured(t.store.capture('t1', t.repo));
      write(join(t.repo, '.gitignore'), 'node_modules/\nbuild/\n');
      write(file, '强制暂存的版本');
      git(t.repo, ['add', '-f', 'build/report.txt']);
      write(file, '后续未暂存的编辑');
      write(ignored, '保留本地');
      const options = { providerCanRollback: true, shared: false };
      const result = t.store.rollback('t1', t.repo, 1, options);
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(read(file), '原始内容');
      assert.equal(read(ignored), '保留本地');
      assert.equal(git(t.repo, ['show', result.backup.commit + ':build/report.txt']), '后续未暂存的编辑');
      assert.ok(!treeFiles(t.repo, result.backup.commit).includes('build/other.txt'));
      const back = t.store.rollback('t1', t.repo, result.backup.seq, options);
      assert.ok(back.ok, JSON.stringify(back));
      assert.equal(git(t.repo, ['show', ':build/report.txt']), '强制暂存的版本');
      assert.equal(read(file), '后续未暂存的编辑');
      assert.equal(read(ignored), '保留本地');
      assert.ok(!treeFiles(t.repo, back.backup.commit).includes('build/other.txt'));
    } finally { t.cleanup(); }
  });

  it('FR-WS-06 不能精确保留意向添加时拒绝恢复，工作区和暂存区都不变', () => {
    const t = setup();
    try {
      write(join(t.repo, 'README.md'), '目标文件');
      captured(t.store.capture('t1', t.repo));
      write(join(t.repo, 'README.md'), '当前文件');
      write(join(t.repo, 'next'), '仅标记，不暂存');
      git(t.repo, ['add', '-N', 'next']);
      const start = status(t.repo);
      refused(t.store.rollback('t1', t.repo, 1, { providerCanRollback: true, shared: false }));
      assert.equal(read(join(t.repo, 'README.md')), '当前文件');
      assert.equal(read(join(t.repo, 'next')), '仅标记，不暂存');
      assert.equal(status(t.repo), start);
    } finally { t.cleanup(); }
  });

  it('FR-WS-06 不覆盖后来被忽略的同名文件或目录，不在恢复忽略规则后删除原有本地文件', () => {
    const t = setup();
    try {
      const options = { providerCanRollback: true, shared: false };
      const config = join(t.repo, '.gitignore');
      const original = read(config);
      const local = join(t.repo, '配置', '我的 本地文件');
      write(local, '旧版本');
      write(join(t.repo, 'src/a.js'), '旧内容');
      captured(t.store.capture('t1', t.repo));
      write(local, '我的数据');
      write(join(t.repo, 'src/a.js'), '当前内容');
      for (const rule of ['配置/我的 本地文件', '配置/']) {
        write(config, original + '\n' + rule + '\n');
        const before = status(t.repo);
        const result = refused(t.store.rollback('t1', t.repo, 1, options));
        assert.match(result.message, /忽略/);
        assert.equal(read(local), '我的数据');
        assert.equal(read(join(t.repo, 'src/a.js')), '当前内容');
        assert.equal(status(t.repo), before);
        assert.equal(t.store.list('t1').length, 1);
      }
      rmSync(join(t.repo, '配置'), { recursive: true });
      write(config, original + '\n个人笔记\n');
      write(join(t.repo, '个人笔记'), '保留这一份');
      const restored = t.store.rollback('t1', t.repo, 1, options);
      assert.ok(restored.ok, JSON.stringify(restored));
      assert.equal(read(local), '旧版本');
      assert.equal(read(join(t.repo, '个人笔记')), '保留这一份');
    } finally { t.cleanup(); }
  });

  it('FR-WS-06 提供方回滚不了它的对话时，在改动任何文件之前就拒绝', () => {
    const t = setup();
    try {
      write(join(t.repo, 'src/a.js'), 'console.log(2)\n');
      captured(t.store.capture('t1', t.repo));
      write(join(t.repo, 'src/a.js'), 'console.log(3)\n');
      write(join(t.repo, 'later.txt'), 'later\n');

      const result: RollbackResult = t.store.rollback('t1', t.repo, 1, { providerCanRollback: false, shared: true, allowShared: true });

      assert.equal(refused(result).code, 'provider-cannot-rollback');
      assert.equal(read(join(t.repo, 'src/a.js')), 'console.log(3)\n', '文件一个都没动');
      assert.ok(existsSync(join(t.repo, 'later.txt')));
      assert.equal(t.store.list('t1', t.repo).length, 1, '也没有多出备份');
    } finally {
      t.cleanup();
    }
  });

  it('FR-WS-06 共用的工作树（线程直接跑在项目根）没有明确确认时不回滚', () => {
    const t = setup();
    try {
      write(join(t.repo, 'src/a.js'), 'console.log(2)\n');
      captured(t.store.capture('t1', t.repo));
      write(join(t.repo, 'src/a.js'), 'console.log(3)\n');
      const result: RollbackResult = t.store.rollback('t1', t.repo, 1, { providerCanRollback: true, shared: true });
      assert.equal(refused(result).code, 'shared-worktree');
      assert.equal(read(join(t.repo, 'src/a.js')), 'console.log(3)\n');
    } finally {
      t.cleanup();
    }
  });

  it('检查点记录在重新打开数据库后仍然读得到；不存在的序号与不在工作树里的目录如实报错', () => {
    const t = setup();
    try {
      write(join(t.repo, 'src/a.js'), 'console.log(2)\n');
      captured(t.store.capture('t1', t.repo));
      // 模拟服务重启：关掉再打开同一个数据库文件
      t.db.close();
      t.db = openDb(t.dir);
      const store = new Checkpoints(t.db);
      assert.equal(store.list('t1', t.repo).length, 1);
      assert.equal(store.latest('t1')?.seq, 1);
      const missing: RollbackResult = store.rollback('t1', t.repo, 9, { providerCanRollback: true, shared: false });
      const outside: RollbackResult = store.rollback('t1', t.dir, 1, { providerCanRollback: true, shared: false });
      assert.equal(refused(missing).code, 'not-found');
      assert.equal(refused(outside).code, 'not-a-worktree');
      const notRepo: CaptureResult = store.capture('t2', t.dir);
      assert.equal(refused(notRepo).code, 'not-a-worktree');
    } finally {
      t.cleanup();
    }
  });

  it('仓库还没有任何提交时也能存检查点、也能回滚', () => {
    const t = setup();
    try {
      const empty = join(t.dir, 'empty');
      git(t.repo, ['init', '-q', '-b', 'main', empty]);
      write(join(empty, 'a.txt'), 'one\n');
      const first = captured(t.store.capture('e1', empty));
      assert.equal(first.headCommit, null);
      assert.equal(first.filesChanged, 1);
      write(join(empty, 'b.txt'), 'two\n');
      rmSync(join(empty, 'a.txt'));
      const result = t.store.rollback('e1', empty, 1, { providerCanRollback: true, shared: true, allowShared: true });
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(read(join(empty, 'a.txt')), 'one\n');
      assert.equal(existsSync(join(empty, 'b.txt')), false);
    } finally {
      t.cleanup();
    }
  });
});
