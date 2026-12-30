import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { git, makeRepo, write } from '../../apps/server/src/workspace/test-helpers.ts';
import { within } from '../../apps/server/src/workspace/checkout.ts';

// 所有工作树均在本次临时目录内创建。保留一个未合并分支和一个有忽略文件的分支作为对照。
export async function prepareWorktrees(core, directory) {
  const parent = realpathSync(directory);
  const cwd = realpathSync(makeRepo(parent, '演示 project'));
  const samples = [];
  const titles = ['核对文档', '补测试', '整理样式', '保留本地文件', '等待合并', '归档后再清理'];
  for (const [i, title] of titles.entries()) {
    const receipt = await core.execute({
      type: 'thread.create', commandId: 'worktree-fixture-' + i, title, driverId: 'fake', command: [process.execPath],
      cwd, projectRoot: cwd, worktree: 'new',
    });
    assert.ok(receipt.ok && receipt.threadId, '临时工作树创建失败');
    const record = core.modules.workspace.getWorktree(receipt.threadId);
    assert.ok(record && within(parent, realpathSync(record.path)) && realpathSync(record.path) !== cwd);
    write(join(record.path, 'src', 'sample-' + i), '合并样本 ' + i + '\n');
    git(record.path, ['add', 'src']);
    git(record.path, ['commit', '-q', '-m', title]);
    if (i !== 4) git(cwd, ['merge', '-q', '--ff-only', record.branch]);
    if (i === 3) write(join(record.path, 'node_modules', 'private.txt'), '只存在于工作树');
    if (i === 5) {
      const archive = await core.execute({ type: 'thread.archive', commandId: 'keep-fixture',
        threadId: record.threadId, archived: true, keepWorktree: true });
      assert.ok(archive.ok && core.getThread(record.threadId)?.isArchived && existsSync(record.path));
    }
    samples.push(record);
  }
  const head = git(cwd, ['rev-parse', 'HEAD']);
  return () => {
    assert.equal(git(cwd, ['rev-parse', 'HEAD']), head, '主工作树提交不应改变');
    for (const [i, item] of samples.entries()) {
      const retained = i === 3 || i === 4;
      assert.equal(existsSync(item.path), retained, '实际移除的目录与确认不符');
      assert.equal(Boolean(core.modules.workspace.getWorktree(item.threadId)), retained);
      const thread = core.getThread(item.threadId);
      assert.ok(thread, '移除目录不应删除线程');
      assert.equal(thread.isArchived, [0, 3, 5].includes(i), '归档状态与操作不符');
      assert.equal(thread.branch, retained ? item.branch : null, '已清理线程应标记为只读');
      assert.equal(git(cwd, ['show', item.branch + ':src/sample-' + i]), '合并样本 ' + i + '\n', '分支提交未保留');
    }
    assert.equal(readFileSync(join(samples[3].path, 'node_modules', 'private.txt'), 'utf8'), '只存在于工作树');
  };
}
