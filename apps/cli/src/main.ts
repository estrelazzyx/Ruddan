#!/usr/bin/env node
/**
 * Ruddan 命令行的入口。
 *
 *   ruddan <命令> [参数…]        命令词写在前，参数写在后
 *   ruddan help <命令>           某条命令的用法；ruddan <命令> --help 也一样
 *   ruddan <命令> --json         只输出一行 JSON 回执，给脚本与智能体用（DP-11）
 *
 * 装好的 Ruddan 里，启动器把不认识的命令转到这里，并用环境变量交代本机服务端在哪（MARINA_URL、MARINA_PORT、
 * MARINA_HOME）。这台设备自己记的环境在 MARINA_HOME 下的 data/client/ 里（ruddan env list）。
 *
 * 退出码：0 办成了；1 没办成；2 用法错了。
 */
import { readFileSync } from 'node:fs';
import { flag, helpOf, parseArgs } from './args.ts';
import { GROUPS, allLeaves, findLeaf, type Group } from './commands/index.ts';
import { GLOBAL_FLAGS, type Leaf } from './context.ts';
import { fail, pad, succeed, type Sink } from './output.ts';
import { loadState } from './state.ts';
import { resolveTarget } from './target.ts';

const HELP_FLAG = { help: { kind: 'boolean', help: '看这条命令的用法' } } as const;

function version(): string {
  try {
    return String(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

function rootHelp(): string {
  const lines = [
    'Ruddan —— 本地优先的编码智能体控制台。这是它的命令行：和界面调同一组方法。',
    '',
    '用法：ruddan <命令> [参数…]      命令词写在前，参数写在后',
    '',
    '命令：',
  ];
  for (const group of GROUPS) lines.push(`  ${pad(group.name, 13)}${group.summary}`);
  lines.push(
    `  ${pad('rpc', 13)}原样调用契约里的一个方法（给脚本与智能体）`,
    `  ${pad('serve', 13)}在前台运行本机的服务端`,
    `  ${pad('help', 13)}ruddan help <命令>，或 ruddan <命令> --help`,
    '',
    '每条命令都认的参数：',
    `  ${pad('--json', 10)}只输出一行 JSON 回执：{ ok, command, data 或 error, next }`,
    `  ${pad('--env', 10)}用这台设备记得的某个环境，而不是本机（ruddan env list）`,
    `  ${pad('--url', 10)}连一个地址：host:端口、ws://…/rpc、wss://…，或 user@host`,
    '',
    `版本 ${version()}。启动、停止、后台服务、自检、备份在装好的 Ruddan 的启动器里（ruddan help）。`,
  );
  return `${lines.join('\n')}\n`;
}

function groupHelp(group: Group): string {
  const lines = [group.summary, '', `用法：ruddan ${group.usage}`, '', '子命令：'];
  for (const leaf of group.leaves) lines.push(`  ${pad(leaf.path.slice(1).join(' '), 18)}${leaf.spec.summary}`);
  lines.push(...group.detail.map((line) => (line === '' ? '' : line)));
  return `${lines.join('\n')}\n`;
}

function leafHelp(leaf: Leaf): string {
  return helpOf(leaf.path.join(' '), leaf.spec, GLOBAL_FLAGS);
}

/** 出错时也把命令名带上（回执里有它）。 */
function commandOf(argv: readonly string[]): string {
  const words: string[] = [];
  for (const token of splitLeadingGlobals(argv).body) {
    if (token.startsWith('-')) break;
    words.push(token);
  }
  return findLeaf(words)?.path.join(' ') ?? (words[0] === undefined ? '' : words.join(' '));
}

/** 有没有要求看帮助。--help 写在哪里都算，哪怕必填的位置参数还没给。 */
function wantsHelp(tokens: readonly string[]): boolean {
  for (const token of tokens) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

/** 带值的全局参数。 */
const GLOBAL_WITH_VALUE: ReadonlySet<string> = new Set(['url', 'env', 'timeout']);

/**
 * 每条命令都认的参数可以写在命令词前面：ruddan --json env list、ruddan --env 家里 thread list。
 * 这里把开头的全局参数摘出来；别的参数写在命令词前面是写错了，留给后面报。
 */
function splitLeadingGlobals(argv: readonly string[]): { leading: string[]; body: string[] } {
  const leading: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? '';
    if (!token.startsWith('--') || token === '--') break;
    const name = token.slice(2).split('=')[0] ?? '';
    if (!(name in GLOBAL_FLAGS) && name !== 'help') break;
    leading.push(token);
    index += 1;
    const takesValue = GLOBAL_WITH_VALUE.has(name) && !token.includes('=');
    if (takesValue) {
      leading.push(argv[index] ?? '');
      index += 1;
    }
  }
  return { leading, body: argv.slice(index) };
}

export async function run(argv: readonly string[], sink: Sink, env: Record<string, string | undefined> = process.env): Promise<number> {
  const { leading, body } = splitLeadingGlobals(argv);
  const bare = { sink, json: argv.includes('--json'), command: commandOf(argv) };
  try {
    const first = body[0];
    if (first === undefined && leading.includes('--version')) {
      return succeed({ sink, json: bare.json, command: 'version' }, { version: version() }, (value) => sink.out(value.version));
    }
    if (first === 'version' || first === '--version' || first === '-v') {
      return succeed({ sink, json: bare.json, command: 'version' }, { version: version() }, (value) => sink.out(value.version));
    }
    if (first === undefined || first === 'help' || first === '--help' || first === '-h') {
      const words = body.slice(1);
      const leaf = findLeaf(words);
      if (leaf !== null) {
        sink.out(leafHelp(leaf));
        return 0;
      }
      const group = words[0] === undefined ? undefined : GROUPS.find((item) => item.name === words[0]);
      if (group !== undefined) {
        sink.out(groupHelp(group));
        return 0;
      }
      if (words.length > 0) {
        sink.err(`ruddan: 不认识的命令：${words.join(' ')}\n\n${rootHelp()}`);
        return 2;
      }
      sink.out(rootHelp());
      return 0;
    }

    // 命令词：开头的那些不以 - 开头的词。其中用不掉的是位置参数；之后的是参数。
    const words: string[] = [];
    let index = 0;
    while (index < body.length && !(body[index] ?? '').startsWith('-')) {
      const word = body[index];
      if (word !== undefined) words.push(word);
      index += 1;
    }
    const leaf = findLeaf(words);
    const rest = [...leading, ...words.slice(leaf?.path.length ?? 0), ...body.slice(index)];
    if (leaf === null) {
      const group = words[0] === undefined ? undefined : GROUPS.find((item) => item.name === words[0]);
      if (group !== undefined) {
        if (words.length === 1 && wantsHelp(argv)) {
          sink.out(groupHelp(group));
          return 0;
        }
        sink.err(`ruddan: ${words[1] === undefined ? '要说清楚做哪件事' : `「${group.name}」没有「${words[1]}」这件事`}\n\n${groupHelp(group)}`);
        return 2;
      }
      if (first !== undefined && first.startsWith('-')) {
        sink.err(`ruddan: 命令词要写在参数前面：ruddan ${first} <命令> 改成 ruddan <命令> ${first}\n\n${rootHelp()}`);
        return 2;
      }
      sink.err(`ruddan: 不认识的命令：${words[0] ?? '（没有给命令）'}\n\n${rootHelp()}`);
      return 2;
    }

    const command = leaf.path.join(' ');
    if (wantsHelp(argv)) {
      sink.out(leafHelp(leaf));
      return 0;
    }
    const args = parseArgs(rest, { ...leaf.spec, flags: { ...GLOBAL_FLAGS, ...HELP_FLAG, ...leaf.spec.flags } }, command);
    const state = loadState(env);
    const target = resolveTarget(args, state, env);
    return await leaf.run({ sink, json: flag(args, 'json'), command, args, state, target });
  } catch (error) {
    return fail(bare, error);
  }
}

const io: Sink = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

if ((import.meta as { main?: boolean }).main === true) {
  process.exitCode = await run(process.argv.slice(2), io);
}

export { allLeaves };
