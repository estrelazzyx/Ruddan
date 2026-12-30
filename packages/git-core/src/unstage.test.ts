import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { git, Repo } from './index.ts';

it('FR-GIT-01 撤销暂存仅允许从确定对象还原所选字面路径的索引', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ruddan-index-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const hash = 'a'.repeat(40);
  const source = '--source=' + hash;
  const literal = ':(top,literal)x';
  for (const args of [
    ['restore', '--staged', source, '--'],
    ['restore', '--staged', '--', literal],
    ['restore', '--staged', source, '--', '*'],
    ['restore', '--staged', '--source=HEAD', '--', literal],
    ['restore', '--staged', source, '--', ':(top,literal)../other'],
    ['restore', '--staged', source, '--', ':(top,literal).'],
    ['restore', '--staged', source, '--', ':(top,literal)/tmp'],
    ['restore', '--staged', source, '--worktree', '--', literal],
    ['restore', '--worktree', source, '--', literal],
    ['reset', '--', literal],
  ]) {
    await assert.rejects(git(args, { cwd }), { code: 'unsafe-argument' });
  }
  await assert.rejects(new Repo(cwd, { reviewRead: true }).unstage(['file'], hash), { code: 'unsafe-argument' });
});
