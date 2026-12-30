import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import { BinaryOverrides, resolveBinary } from './overrides.ts';

const tempDir = (): string => mkdtempSync(join(tmpdir(), 'marina-overrides-'));

/** 在 dir 里放一个名叫 name 的可执行文件。 */
function putExecutable(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

describe('逐个覆盖智能体程序的路径（FR-INS-08）', () => {
  it('先看用户的覆盖，再看服务进程的 PATH，最后看登录 shell 的 PATH', (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const serviceBin = join(dir, 'service-bin');
    const shellBin = join(dir, 'shell-bin');
    const customBin = join(dir, 'custom-bin');
    putExecutable(serviceBin, 'fake-agent');
    const onShellPath = putExecutable(shellBin, 'fake-agent');
    const custom = putExecutable(customBin, 'my-own-agent');

    assert.deepEqual(resolveBinary('fake-agent', { servicePath: serviceBin, shellPath: shellBin }), {
      status: 'found',
      path: join(serviceBin, 'fake-agent'),
      source: 'servicePath',
    });
    assert.deepEqual(resolveBinary('fake-agent', { servicePath: join(dir, 'empty'), shellPath: shellBin }), {
      status: 'notOnServicePath',
      path: onShellPath,
    });
    assert.deepEqual(resolveBinary('fake-agent', { servicePath: join(dir, 'empty'), shellPath: null }), {
      status: 'notInstalled',
    });
    assert.deepEqual(resolveBinary('other-agent', { servicePath: serviceBin, shellPath: shellBin }), {
      status: 'notInstalled',
    });

    const overrides = new Map([['fake-agent', custom]]);
    assert.deepEqual(resolveBinary('fake-agent', { overrides, servicePath: serviceBin, shellPath: shellBin }), {
      status: 'found',
      path: custom,
      source: 'override',
    });
    // 别的程序不受这条覆盖影响。
    assert.deepEqual(resolveBinary('other-agent', { overrides, servicePath: serviceBin, shellPath: shellBin }), {
      status: 'notInstalled',
    });
  });

  it('覆盖的路径不可用时如实报告，不悄悄换回 PATH 里找到的那个', (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const serviceBin = join(dir, 'service-bin');
    const found = putExecutable(serviceBin, 'fake-agent');
    writeFileSync(join(dir, 'not-executable'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });

    const missing = new Map([['fake-agent', join(dir, 'missing')]]);
    assert.deepEqual(resolveBinary('fake-agent', { overrides: missing, servicePath: serviceBin, shellPath: null }), {
      status: 'overrideInvalid',
      override: join(dir, 'missing'),
      fallback: { path: found, source: 'servicePath' },
    });
    assert.deepEqual(resolveBinary('fake-agent', { overrides: missing, servicePath: join(dir, 'empty'), shellPath: null }), {
      status: 'overrideInvalid',
      override: join(dir, 'missing'),
      fallback: null,
    });
    const notExecutable = new Map([['fake-agent', join(dir, 'not-executable')]]);
    assert.equal(resolveBinary('fake-agent', { overrides: notExecutable }).status, 'overrideInvalid');
  });

  it('覆盖会落库，可以逐个清除；关掉数据库再打开还在', (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'marina.db');
    let db = new Db(file);
    let at = 1000;
    const first = new BinaryOverrides({ db, now: () => at });
    first.set('fake-agent', '/custom/agent');
    at += 1;
    first.set('fake-agent', '/custom/agent-v2');
    first.set('other-agent', '/opt/other');
    db.close();

    db = new Db(file);
    t.after(() => db.close());
    const reopened = new BinaryOverrides({ db });
    assert.equal(reopened.get('fake-agent'), '/custom/agent-v2');
    assert.deepEqual(reopened.list(), [
      { binary: 'fake-agent', path: '/custom/agent-v2', updatedAt: 1001 },
      { binary: 'other-agent', path: '/opt/other', updatedAt: 1001 },
    ]);
    assert.equal(reopened.get('unknown-agent'), null);
    assert.equal(reopened.clear('fake-agent'), true);
    assert.equal(reopened.clear('fake-agent'), false);
    assert.deepEqual([...reopened.asMap()], [['other-agent', '/opt/other']]);
  });
});
