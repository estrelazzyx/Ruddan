/**
 * 不起服务端也能测的部分：帮助、用法错误、退出码、--json 回执的形状、选择器、状态放在哪里。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { parseArgs, type CommandSpec } from '../src/args.ts';
import { displayWidth, select } from '../src/errors.ts';
import { pad } from '../src/output.ts';
import { run } from '../src/main.ts';
import { GLOBAL_FLAGS } from '../src/context.ts';
import { stateDir } from '../src/state.ts';
import { localBaseUrl, resolveTarget } from '../src/target.ts';
import { createEnvironmentBook, createMemoryCredentialStore } from '../src/connect.ts';
import type { ClientState } from '../src/state.ts';

const homes: string[] = [];
const home = (): string => {
  const created = mkdtempSync(join(tmpdir(), 'marina-cli-'));
  homes.push(created);
  return created;
};
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  out: string;
  err: string;
  json: Record<string, unknown> | null;
}

/** MARINA_URL 指向一个没人听的端口：任何要连本机服务端的命令都会得到「没在运行」。 */
async function cli(args: string[], env: Record<string, string> = {}): Promise<Outcome> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, {
    MARINA_HOME: home(),
    MARINA_URL: 'http://127.0.0.1:1',
    ...env,
  });
  const only = out.length === 1 ? out[0] : undefined;
  return {
    code,
    out: out.join('\n'),
    err: err.join('\n'),
    json: only !== undefined && only.startsWith('{') ? (JSON.parse(only) as Record<string, unknown>) : null,
  };
}

describe('帮助与用法', () => {
  it('不带参数、--help、help：列出命令，退出码 0', async () => {
    for (const args of [[], ['--help'], ['help'], ['-h']]) {
      const result = await cli(args);
      assert.equal(result.code, 0, args.join(' '));
      assert.match(result.out, /用法：ruddan <命令>/);
      for (const name of ['pair', 'env', 'thread', 'inbox', 'delegate', 'checkpoint', 'workspace', 'rpc', 'serve']) {
        assert.ok(result.out.split('\n').some(line => line.trimStart().startsWith(name + ' ')), name);
      }
      assert.equal(result.err, '');
    }
  });

  it('每条命令与每一组都有自己的帮助；ruddan <命令> --help 与 ruddan help <命令> 一样', async () => {
    const long = await cli(['help', 'pair', 'create']);
    const short = await cli(['pair', 'create', '--help']);
    assert.equal(long.code, 0);
    assert.equal(short.code, 0);
    assert.equal(long.out, short.out);
    assert.match(long.out, /用法：ruddan pair create/);
    assert.doesNotMatch(long.out, /pair create pair create/);
    assert.match(long.out, /--role <角色>/);
    assert.match(long.out, /--scope <作用域>（可多次）/);
    assert.match(long.out, /--json/);
    const group = await cli(['help', 'env']);
    assert.equal(group.code, 0);
    assert.match(group.out, /子命令：/);
    for (const sub of ['list', 'add', 'probe', 'use', 'rm', 'status']) assert.match(group.out, new RegExp(`\\b${sub}\\b`), sub);
    const redeem = await cli(['pair', 'redeem', '--help']);
    assert.match(redeem.out, /位置参数：\n  <配对码或链接>/);
    const rpc = await cli(['help', 'rpc']);
    assert.match(rpc.out, /--idempotency-key/);
    for (const [group, commands] of [
      ['delegate', ['list', 'create', 'message', 'stop', 'retry', 'reset', 'confirm-running', 'confirm-stopped']],
      ['checkpoint', ['list', 'retry']],
      ['workspace', ['install-info', 'approve-install', 'revoke-install']],
    ] as const) {
      const summary = await cli(['help', group]);
      const quick = await cli([group, '--help']);
      assert.equal(quick.code, 0);
      assert.equal(quick.out, summary.out);
      for (const command of commands) {
        assert.ok(summary.out.includes(command));
        const leaf = await cli([group, command, '--help']);
        assert.equal(leaf.code, 0);
        assert.ok(leaf.out.includes('ruddan ' + group + ' ' + command + ' <线程>'));
        assert.equal(leaf.out, (await cli(['help', group, command])).out);
      }
    }
  });

  it('版本：一行版本号；--json 时是回执', async () => {
    const plain = await cli(['--version']);
    assert.equal(plain.code, 0);
    assert.match(plain.out, /^\d+\.\d+\.\d+/);
    const json = await cli(['--json', '--version']);
    const jsonAfter = await cli(['--version', '--json']);
    assert.equal(jsonAfter.code, 0);
    assert.deepEqual(jsonAfter.json, json.json);
    assert.equal(json.code, 0);
    assert.deepEqual(json.json, { ok: true, command: 'version', data: { version: plain.out.trim() }, next: [] });
    assert.equal((await cli(['version'])).out.trim(), plain.out.trim());
  });

  it('不认识的命令、缺子命令、参数写在命令前面、参数不对：退出码 2，并指到该看的帮助', async () => {
    const unknown = await cli(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /不认识的命令：frobnicate/);
    assert.match(unknown.err, /用法：ruddan <命令>/);

    const bare = await cli(['pair']);
    assert.equal(bare.code, 2);
    assert.match(bare.err, /要说清楚做哪件事/);
    const noSub = await cli(['pair', 'explode']);
    assert.equal(noSub.code, 2);
    assert.match(noSub.err, /「pair」没有「explode」这件事/);

    // 只有每条命令都认的参数才能写在命令词前面；某条命令自己的参数写在前面是写错了。
    const flagFirst = await cli(['--all', 'thread', 'list']);
    assert.equal(flagFirst.code, 2);
    assert.match(flagFirst.err, /命令词要写在参数前面/);
    const globalsFirst = await cli(['--json', 'env', 'list']);
    assert.equal(globalsFirst.code, 0);
    assert.equal(globalsFirst.json?.['ok'], true, 'ruddan --json env list 也认');

    const badFlag = await cli(['thread', 'list', '--nope']);
    assert.equal(badFlag.code, 2);
    assert.match(badFlag.err, /不认识的参数：--nope/);
    assert.match(badFlag.err, /ruddan thread list --help/);

    const badLimit = await cli(['thread', 'list', '--limit', '0', '--json']);
    assert.equal(badLimit.code, 2);
    assert.equal(badFlag.code, 2);
    assert.equal(badLimit.json?.['ok'], false);
    assert.equal((badLimit.json?.['error'] as { code: string }).code, 'usage');
    // 全局参数写在命令词前面也认；位置参数夹在中间也认。10.0.0.1 上没有 Ruddan，所以是「连不上」而不是用法错。
    const moved = await cli(['--json', 'env', 'probe', '10.0.0.1']);
    assert.equal(moved.code, 1, moved.out + moved.err);
    assert.equal((moved.json?.['error'] as { code: string }).code, 'unreachable');
    const preEnv = await cli(['--env', 'nope', 'thread', 'list', '--json']);
    assert.equal(preEnv.code, 1);
    assert.equal((preEnv.json?.['error'] as { code: string }).code, 'not_found');
  });
});

describe('本机服务端没在运行', () => {
  it('--json：一行回执，ok 为 false，带错误码与下一步；退出码 1', async () => {
    const result = await cli(['env', 'status', '--json']);
    assert.equal(result.code, 1);
    assert.deepEqual(Object.keys(result.json ?? {}), ['ok', 'command', 'error', 'next']);
    assert.equal(result.json?.['ok'], false);
    assert.equal(result.json?.['command'], 'env status');
    assert.equal((result.json?.['error'] as { code: string }).code, 'not_running');
    assert.match(String((result.json?.['next'] as string[])[0]), /ruddan --env <名字>/);
    assert.equal(result.err, '', '--json 时什么都走标准输出');
  });

  it('给人看：写到标准错误，一句话加下一步', async () => {
    const result = await cli(['thread', 'list']);
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.match(result.err, /ruddan thread list: 本机没有运行 Ruddan 服务端/);
    assert.match(result.err, /下一步：.*ruddan serve/);
  });
});

describe('这台设备记得的环境', () => {
  it('一开始是空的；切到一个不存在的环境要说清楚', async () => {
    const empty = await cli(['env', 'list']);
    assert.equal(empty.code, 0);
    assert.match(empty.out, /还没有记住任何环境/);
    assert.match(empty.out, /下一步：/);

    const nobody = await cli(['env', 'use', 'nobody', '--json']);
    assert.equal(nobody.code, 1);
    assert.equal((nobody.json?.['error'] as { code: string }).code, 'not_found');

    const badAddress = await cli(['env', 'add', 'wss://user:pw@host.example.com/rpc', '--json']);
    assert.equal(badAddress.code, 1);
    assert.equal((badAddress.json?.['error'] as { code: string }).code, 'invalid_route');
    assert.match((badAddress.json?.['error'] as { message: string }).message, /用户名或密码/);

    const sshWithoutEnv = await cli(['env', 'add', 'me@home.example.com', '--json']);
    assert.equal(sshWithoutEnv.code, 2);
    assert.match((sshWithoutEnv.json?.['error'] as { message: string }).message, /--env/);
  });

  it('状态放在哪里：MARINA_HOME 优先，其次 MARINA_DATA_DIR，都没有就在 ~/.marina/client', () => {
    assert.equal(stateDir({ MARINA_HOME: '/a' }), '/a/data/client');
    assert.equal(stateDir({ MARINA_HOME: '/a', MARINA_DATA_DIR: '/d' }), '/a/data/client');
    assert.equal(stateDir({ MARINA_DATA_DIR: '/d' }), '/d/client');
    assert.equal(stateDir({}), join(homedir(), '.marina', 'client'));
  });

  it('这次连谁：--url 与 --env 只能给一个；回环的 http 地址算本机；MARINA_URL 优先于 MARINA_PORT', () => {
    const spec: CommandSpec = { summary: '', usage: '', flags: GLOBAL_FLAGS };
    const state = (): ClientState => ({ dir: '', book: createEnvironmentBook(), credentials: createMemoryCredentialStore(), save: () => {} });
    const book = state();
    book.book.add({ id: 'env-12345678', name: '家里' });
    const env = { MARINA_URL: 'http://127.0.0.1:1' };
    for (const unavailable of ['stopped', 'unverified', 'no_port']) {
      const fromLauncher = { MARINA_URL: '', MARINA_PORT: '', MARINA_LAUNCHER_UNAVAILABLE: unavailable };
      assert.deepEqual(resolveTarget(parseArgs([], spec, 'x'), book, fromLauncher), { kind: 'local', unavailable });
      assert.equal(resolveTarget(parseArgs(['--env', '家里'], spec, 'x'), book, fromLauncher).kind, 'environment');
      assert.deepEqual(resolveTarget(parseArgs(['--url', env.MARINA_URL], spec, 'x'), book, fromLauncher),
        { kind: 'local', baseUrl: env.MARINA_URL });
    }
    assert.deepEqual(resolveTarget(parseArgs([], spec, 'x'), book, env), { kind: 'local', baseUrl: 'http://127.0.0.1:1' });
    assert.deepEqual(resolveTarget(parseArgs(['--env', '家里'], spec, 'x'), book), { kind: 'environment', entry: book.book.get('env-12345678') });
    assert.equal(resolveTarget(parseArgs(['--env', 'env-12'], spec, 'x'), book, env).kind, 'environment', '标识写前几位就行');
    assert.deepEqual(resolveTarget(parseArgs(['--url', 'http://127.0.0.1:47100/'], spec, 'x'), book, env), { kind: 'local', baseUrl: 'http://127.0.0.1:47100/' });
    assert.equal(resolveTarget(parseArgs(['--url', '192.168.1.8'], spec, 'x'), book).kind, 'address');
    assert.throws(() => resolveTarget(parseArgs(['--url', 'a', '--env', 'b'], spec, 'x'), book), /只能给一个/);
    assert.throws(() => resolveTarget(parseArgs(['--env', 'zzz'], spec, 'x'), book), /没有环境「zzz」/);
    assert.equal(localBaseUrl({ MARINA_URL: 'http://127.0.0.1:5000/', MARINA_PORT: '6000' }), 'http://127.0.0.1:5000');
    assert.equal(localBaseUrl({ MARINA_PORT: '6000' }), 'http://127.0.0.1:6000');
    assert.equal(localBaseUrl({}), 'http://127.0.0.1:47100');
    assert.throws(() => localBaseUrl({ MARINA_URL: 'https://remote.example.org' }), /回环/);
    assert.throws(() => localBaseUrl({ MARINA_PORT: '65536' }), /回环/);
  });
});

describe('小工具', () => {
  it('选择器：完全相同、唯一前缀、名字；对不上或者对上不止一个都不猜', () => {
    const items = [{ id: 'env-aaaa-1', name: '家里' }, { id: 'env-aaaa-2', name: '公司' }, { id: 'env-bbbb-1', name: '测试机' }];
    const name = (item: { name: string }): string => item.name;
    assert.equal(select(items, 'env-aaaa-1', '环境', name).name, '家里');
    assert.equal(select(items, 'env-b', '环境', name).name, '测试机');
    assert.equal(select(items, '公司', '环境', name).id, 'env-aaaa-2');
    assert.equal(select(items, '测', '环境', name).name, '测试机');
    assert.throws(() => select(items, 'env-aaaa', '环境', name), /对上了 2 个/);
    assert.throws(() => select(items, 'env-zzz', '环境', name), /没有环境「env-zzz」.*env-aaaa-1（家里）/);
    assert.throws(() => select([], 'x', '环境', name), /没有环境可选/);
  });

  it('中文按两格算，表格才对得齐', () => {
    assert.equal(displayWidth('abc'), 3);
    assert.equal(displayWidth('配对码'), 6);
    assert.equal(displayWidth('a配'), 3);
    assert.equal(pad('配对码', 10).length, 7, '4 个汉字占 8 格，再补 2 个空格');
    assert.equal(pad('很长很长很长很长', 6), '很长很长很长很长', '超宽的不截断');
  });

  it('参数解析：开关、带值、可多次、等号写法；错的都说清楚', () => {
    const spec: CommandSpec = {
      summary: '',
      usage: '',
      flags: {
        json: { kind: 'boolean', help: '' },
        name: { kind: 'string', help: '' },
        scope: { kind: 'repeatable', help: '' },
      },
      positionals: [{ name: '方法', required: true }, { name: '参数' }],
    };
    const ok = parseArgs(['rpc', '--json', '--name=a', '--scope', 'x', '--scope=y', '--', '--not-a-flag'], spec, 'x');
    assert.equal(ok.values.get('json'), true);
    assert.equal(ok.values.get('name'), 'a');
    assert.deepEqual(ok.values.get('scope'), ['x', 'y']);
    assert.deepEqual(ok.positionals, ['rpc', '--not-a-flag'], '-- 之后的不当参数，原样保留');
    assert.throws(() => parseArgs(['--name'], spec, 'x'), /后面需要一个值/);
    assert.throws(() => parseArgs(['--json=1'], spec, 'x'), /是开关，不带值/);
    assert.throws(() => parseArgs(['a', 'b', 'c'], spec, 'x'), /多了一个参数/);
  });
});
