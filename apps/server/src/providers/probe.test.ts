import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Db } from '../db.ts';
import { createCliProbeRunner, mentionsArg, parseVersion, compareVersions, selectArgs, ProbeCache } from './probe.ts';
import type { ArgRule, ProbeResult } from './probe.ts';
import type { ProviderInstance } from './types.ts';

interface FakeOptions {
  version: string;
  /** 帮助文本里列出的参数。 */
  helpFlags: string[];
  /** 对 --help 一言不发、直接以非零退出。 */
  silentHelp?: boolean;
  /** --version 时报告自己有没有看到服务进程里的密钥。 */
  leakCheck?: boolean;
}

// 全仓并行时启动测试子进程可能超过 3 秒，缓存过期仍由模拟时钟控制。
const timeoutMs = 15_000;
const tempDir = (): string => mkdtempSync(join(tmpdir(), 'marina-probe-'));

/** 写一个真的能运行的假智能体：把每次被调用的参数记到 calls.log 里。 */
function writeFakeAgent(dir: string, options: FakeOptions): string {
  const file = join(dir, 'fake-agent');
  const versionLine = options.leakCheck
    ? '  --version) if [ -n "$MARINA_TEST_API_KEY" ]; then echo "leaked $MARINA_TEST_API_KEY"; else echo "fake-agent 1.0.0"; fi; exit 0;;'
    : `  --version) echo "fake-agent ${options.version}"; exit 0;;`;
  const helpBody = options.silentHelp
    ? ['  --help) exit 1;;']
    : [
        "  --help) cat <<'USAGE'",
        'usage: fake-agent [options]',
        ...options.helpFlags.map((flag) => `  ${flag}`),
        'USAGE',
        '  exit 0;;',
      ];
  writeFileSync(
    file,
    ['#!/bin/sh', `echo "$1" >> "${dir}/calls.log"`, 'case "$1" in', versionLine, ...helpBody, '  *) echo "unknown option" >&2; exit 2;;', 'esac', ''].join('\n'),
    { mode: 0o755 },
  );
  return file;
}

const callCount = (dir: string): number => {
  const log = join(dir, 'calls.log');
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').length : 0;
};

const makeInstance = (id: string): ProviderInstance => ({
  id,
  driverId: 'driver-a',
  label: id,
  program: null,
  dataDir: null,
  env: {},
  args: [],
  secretNames: [],
  maxConcurrentTurns: 1,
  createdAt: 0,
  updatedAt: 0,
});

const probeOf = (version: string | null, supports: Record<string, boolean>): ProbeResult => ({
  binary: '/opt/agents/agent',
  versionRaw: version,
  version,
  supports,
  probedAt: 0,
});

describe('版本解析与按版本选参数（FR-PRV-14）', () => {
  it('从版本输出里解析出 x.y.z，认得出预发布后缀，不把年份当成版本', () => {
    assert.equal(parseVersion('1.2.3'), '1.2.3');
    assert.equal(parseVersion('  agent v2.1.0 (build 7)  '), '2.1.0');
    assert.equal(parseVersion('1.0.0-beta.1'), '1.0.0-beta.1');
    assert.equal(parseVersion('0.9'), '0.9.0');
    assert.equal(parseVersion('Copyright 2026 Agent\n1.4.0'), '1.4.0');
    assert.equal(parseVersion('no version here'), null);
    assert.equal(parseVersion(null), null);
  });

  it('比较版本：预发布排在同号正式版之前', () => {
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
    assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
    assert.equal(compareVersions('1.2.0', '1.2.1'), -1);
    assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
    assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
    assert.equal(compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  });

  it('帮助文本里提到了参数才算支持；--resume 不算提到 --resume-session', () => {
    const help = 'usage: agent [--resume <id>] [--resume-session <id>] [--model NAME]';
    assert.equal(mentionsArg(help, '--resume'), true);
    assert.equal(mentionsArg(help, '--resume-session'), true);
    assert.equal(mentionsArg(help, '--model'), true);
    assert.equal(mentionsArg(help, '--resum'), false);
    assert.equal(mentionsArg(help, '--permission-mode'), false);
  });

  it('核实过且版本够的参数才加；没探测过或版本不明就一个都不加', () => {
    const rules: ArgRule[] = [
      { flag: '--flag-a' },
      { flag: '--flag-b', minVersion: '2.0.0' },
      { flag: '--flag-c', minVersion: '1.0.0' },
      { flag: '--flag-d', minVersion: null },
    ];
    assert.deepEqual(selectArgs(probeOf('1.5.0', { '--flag-a': true, '--flag-b': true, '--flag-c': true, '--flag-d': true }), rules), [
      '--flag-a',
      '--flag-c',
      '--flag-d',
    ]);
    // 版本解析不出来时，有版本要求的参数都不加。
    assert.deepEqual(selectArgs(probeOf(null, { '--flag-a': true, '--flag-b': true, '--flag-c': true, '--flag-d': true }), rules), [
      '--flag-a',
      '--flag-d',
    ]);
    // 帮助文本里没有的参数不加。
    assert.deepEqual(selectArgs(probeOf('3.0.0', { '--flag-a': false, '--flag-b': true }), rules), ['--flag-b']);
    assert.deepEqual(selectArgs(null, rules), []);
  });
});

describe('ProbeCache：探测与缓存（FR-PRV-14）', () => {
  it('探测走真实的程序；结果按实例缓存，程序没变、没过期就不再运行它', async (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = new Db(join(dir, 'marina.db'));
    t.after(() => db.close());
    let now = 1_000_000;
    const cache = new ProbeCache({ db, runner: createCliProbeRunner({ timeoutMs }), now: () => now, ttlMs: 1000 });
    const args = ['--resume', '--permission-mode', '--model'];
    const binary = writeFakeAgent(dir, {
      version: '1.2.3',
      helpFlags: ['--resume <id>', '--permission-mode <mode>', '--resume-session <id>'],
    });
    const a = makeInstance('a');
    const b = makeInstance('b');

    const first = await cache.get(a, binary, args);
    assert.equal(first.version, '1.2.3');
    assert.equal(first.versionRaw, 'fake-agent 1.2.3');
    assert.deepEqual(first.supports, { '--resume': true, '--permission-mode': true, '--model': false });
    assert.equal(callCount(dir), 2, '--version 一次，--help 一次');

    now += 10;
    assert.deepEqual(await cache.get(a, binary, args), first);
    assert.equal(callCount(dir), 2, '同一个实例、程序没变：用缓存');

    // 同一个驱动的另一个实例有自己的缓存，不串用。
    const { probedAt: _firstAt, ...firstFacts } = first;
    const { probedAt: _otherAt, ...otherFacts } = await cache.get(b, binary, args);
    assert.deepEqual(otherFacts, firstFacts);
    assert.equal(callCount(dir), 4);

    now += 5000;
    await cache.get(a, binary, args);
    assert.equal(callCount(dir), 6, '放久了要重新探测');

    // 用户升级了程序：文件变了，重新探测，结论跟着变。
    const upgraded = writeFakeAgent(dir, {
      version: '1.3.0',
      helpFlags: ['--resume <id>', '--permission-mode <mode>', '--resume-session <id>', '--model <name>'],
    });
    const after = await cache.get(a, upgraded, args);
    assert.equal(after.version, '1.3.0');
    assert.equal(after.supports['--model'], true);
    assert.equal(callCount(dir), 8);

    // 候选参数变了，也得重新问。
    await cache.get(a, upgraded, [...args, '--verbose']);
    assert.equal(callCount(dir), 10);

    cache.invalidate('a');
    await cache.get(a, upgraded, [...args, '--verbose']);
    assert.equal(callCount(dir), 12);
  });

  it('没有候选参数时不问帮助文本；取不到帮助文本时参数一律算不支持', async (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = new Db(join(dir, 'marina.db'));
    t.after(() => db.close());
    const cache = new ProbeCache({ db, runner: createCliProbeRunner({ timeoutMs }) });
    const binary = writeFakeAgent(dir, { version: '0.9.0', helpFlags: [], silentHelp: true });

    const versionOnly = await cache.get(makeInstance('a'), binary, []);
    assert.equal(versionOnly.version, '0.9.0');
    assert.deepEqual(versionOnly.supports, {});
    assert.equal(callCount(dir), 1);

    const noHelp = await cache.get(makeInstance('b'), binary, ['--resume']);
    assert.equal(noHelp.version, '0.9.0');
    assert.deepEqual(noHelp.supports, { '--resume': false });
  });

  it('探测时程序看不到服务进程里的密钥', async (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = new Db(join(dir, 'marina.db'));
    t.after(() => db.close());
    const binary = writeFakeAgent(dir, { version: 'unused', helpFlags: [], leakCheck: true });
    const runner = createCliProbeRunner({ timeoutMs, env: { PATH: process.env.PATH, MARINA_TEST_API_KEY: 'sk-test-server-secret' } });
    const cache = new ProbeCache({ db, runner });
    const result = await cache.get(makeInstance('a'), binary, []);
    assert.equal(result.versionRaw, 'fake-agent 1.0.0');
  });

  it('程序不存在时给出明确的原因', async (t) => {
    const dir = tempDir();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const db = new Db(join(dir, 'marina.db'));
    t.after(() => db.close());
    const cache = new ProbeCache({ db, runner: createCliProbeRunner({ timeoutMs }) });
    await assert.rejects(cache.get(makeInstance('a'), join(dir, 'missing-agent'), []), /找不到程序/);
  });
});
