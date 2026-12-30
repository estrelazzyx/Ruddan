/**
 * ruddan env：这台设备记得哪些环境、各走哪条路由、当前用哪一个（FR-RMT-03、08、18；FR-ENV-07）。
 *
 * 环境簿里没有秘密：只有环境标识、名字与路由。凭据在凭据库里，按环境存——所以给一个环境加第二条路由之后，
 * 不用重新配对（一次配对所有路由有效）。
 *
 * 加路由之前先读对方的环境描述（不发任何凭据），弄清这个地址背后是谁。SSH 路由探不了（要等隧道起来），
 * 所以必须用 --env 说明它通向哪个环境。
 */
import type { EnvStatus } from '@marina/contracts';
import {
  defaultPriority,
  describeRoute,
  parseRouteInput,
  routeWarnings,
  type EnvironmentEntry,
  type Route,
  type RouteKind,
} from '../connect.ts';
import { text } from '../args.ts';
import { describeAddress } from '../client.ts';
import type { CommandContext, Leaf } from '../context.ts';
import { withCaller } from '../context.ts';
import { CliError, select, usageError } from '../errors.ts';
import { formatTime, pad, succeed } from '../output.ts';

const KIND_LABEL: Readonly<Record<RouteKind, string>> = { lan: '局域网', tailnet: '组网', public: '公网', ssh: 'SSH' };
const short = (id: string): string => (id.length <= 12 ? id : `${id.slice(0, 12)}…`);
const quote = (value: string): string => (/^[\w.:@/[\]-]+$/.test(value) ? value : JSON.stringify(value));
const KINDS: readonly RouteKind[] = ['lan', 'tailnet', 'public', 'ssh'];

/** env probe 的回执：对上了给身份，对不上给原因与该怎么办。 */
type ProbeData =
  | { address: string; kind: RouteKind; ok: true; environmentId: string; name: string; version: string; protocol: number; clockSkewMs: number }
  | { address: string; kind: RouteKind; ok: false; problem: string; message: string; fix: string };

const kindOf = (value: string | undefined): RouteKind | undefined => {
  if (value === undefined) return undefined;
  if (!(KINDS as readonly string[]).includes(value)) throw usageError(`--kind 只能是 ${KINDS.join('、')}，不是「${value}」`, 'env add');
  return value as RouteKind;
};

const addressFlag = { kind: 'string', value: '地址', help: '对方的地址：host[:端口]、ws://…/rpc、wss://…，或 user@host（SSH）' } as const;

interface ListedRoute {
  id: string;
  kind: RouteKind;
  url: string | null;
  ssh: Route['ssh'] | null;
  priority: number;
  label: string | null;
  description: string;
}

const listCommand: Leaf = {
  path: ['env', 'list'],
  spec: {
    summary: '列出这台设备记得的环境、各自的路由，以及哪个是当前环境。',
    usage: 'env list',
    flags: {},
  },
  async run(context) {
    const { book, credentials } = context.state;
    const active = book.activeId();
    const data = {
      active,
      environments: book.list().map((entry) => ({
        id: entry.id,
        name: entry.name,
        current: entry.id === active,
        paired: credentials.get(entry.id) !== null,
        addedAt: entry.addedAt,
        routes: entry.routes.map(
          (route): ListedRoute => ({
            id: route.id,
            kind: route.kind,
            url: route.url,
            ssh: route.ssh ?? null,
            priority: route.priority ?? defaultPriority(route.kind),
            label: route.label ?? null,
            description: describeRoute(route),
          }),
        ),
      })),
    };
    return succeed(
      context,
      data,
      (value) => {
        if (value.environments.length === 0) {
          context.sink.out('还没有记住任何环境。');
          return;
        }
        for (const entry of value.environments) {
          context.sink.out(`${entry.current ? '*' : ' '} ${entry.name}（${short(entry.id)}）  ${entry.paired ? '已配对' : '未配对'}`);
          for (const route of entry.routes) context.sink.out(`      ${route.description}${route.priority !== defaultPriority(route.kind) ? `  优先级 ${route.priority}` : ''}`);
          if (entry.routes.length === 0) context.sink.out('      （没有路由）');
        }
        context.sink.out('（* 是当前环境；路由按试的先后排，数字小的先试）');
      },
      data.environments.every((entry) => !entry.paired) ? ['配对一个环境：在它上面运行 ruddan pair create，然后在这台设备上运行 ruddan pair redeem <配对码> --url <地址>'] : [],
    );
  },
};

const probe: Leaf = {
  path: ['env', 'probe'],
  spec: {
    summary: '读一个地址背后是谁：环境标识、名字、版本、两端时钟差。不发任何凭据。',
    usage: 'env probe <地址>',
    flags: {},
    positionals: [{ name: '地址', required: true }],
    detail: ['用来在加路由之前确认地址没写错；也是诊断的第一步（FR-OPS-09）。'],
  },
  async run(context) {
    const address = context.args.positionals[0] ?? '';
    const result = await describeAddress(address);
    const check = result.descriptor;
    let data: ProbeData;
    if (check.ok) {
      data = {
        address: result.address,
        kind: result.kind,
        ok: true,
        environmentId: check.descriptor.environmentId,
        name: check.descriptor.name,
        version: check.descriptor.version,
        protocol: check.descriptor.protocol,
        clockSkewMs: check.skewMs,
      };
    } else {
      data = { address: result.address, kind: result.kind, ok: false, problem: check.problem, message: check.message, fix: check.fix };
    }
    const paired = data.ok && thisDevicePaired(context, data.environmentId);
    // 探测本身办成了（读到了对方的回答）；「不是 Ruddan」那种情况在 describeAddress 里就抛错了，到不了这里。
    const next: string[] = !data.ok
      ? [data.fix]
      : [
          `记住它：ruddan env add ${address}`,
          paired
            ? `直接用（这台设备已经和它配对过）：ruddan --env ${quote(environmentName(context, data.environmentId))} thread list`
            : `配对（先在那个环境上运行 ruddan pair create）：ruddan pair redeem <配对码> --url ${address}`,
        ];
    return succeed(
      context,
      data,
      (value) => {
        if (!value.ok) {
          context.sink.out(`${pad('地址', 12)}${value.address}`);
          context.sink.out(`${pad('问题', 12)}${value.message}`);
          return;
        }
        context.sink.out(`${pad('地址', 12)}${value.address}`);
        context.sink.out(`${pad('环境', 12)}${value.name || '（没有名字）'}（${value.environmentId}）`);
        context.sink.out(`${pad('版本', 12)}${value.version || '未知'}，线协议第 ${value.protocol} 版`);
        context.sink.out(`${pad('时钟差', 12)}${clockText(value.clockSkewMs)}`);
        context.sink.out(`${pad('类型', 12)}${KIND_LABEL[value.kind]}`);
      },
      next,
    );
  },
};

const clockText = (skewMs: number): string =>
  Math.abs(skewMs) < 2_000 ? '基本一致' : `对方比本机${skewMs > 0 ? '快' : '慢'} ${Math.round(Math.abs(skewMs) / 1_000)} 秒`;

function thisDevicePaired(context: CommandContext, environmentId: string): boolean {
  return context.state.credentials.get(environmentId) !== null;
}

function environmentName(context: CommandContext, environmentId: string): string {
  return context.state.book.get(environmentId)?.name ?? environmentId;
}

const add: Leaf = {
  path: ['env', 'add'],
  spec: {
    summary: '记住一个环境，或者给它加一条路由。直连地址会先探测，弄清背后是谁。',
    usage: 'env add <地址> [--env 环境] [--name 名字] [--kind 类型] [--label 标签] [--priority 数字]',
    flags: {
      name: { kind: 'string', value: '名字', help: '给这个环境起的名字（只有新环境才用得上）' },
      kind: { kind: 'string', value: '类型', help: `lan（局域网）、tailnet（组网）、public（公网）、ssh。省略时按地址推断：${KINDS.join('、')}` },
      label: { kind: 'string', value: '标签', help: '给这条路由起的名字，例如「回家」' },
      priority: { kind: 'string', value: '数字', help: '小的先试。省略时按类型：局域网 0、组网 10、SSH 20、公网 30' },
    },
    positionals: [{ name: '地址', required: true }],
    detail: [
      '地址里不要带令牌、配对码或密码：带用户名密码、查询串、#片段的地址不收。',
      '公网上的明文地址（ws://）不收：请在前面放 HTTPS 反向代理，用 wss://。',
      'SSH 路由探不了，要用 --env 说明它通向哪个已经记住的环境。',
    ],
  },
  async run(context) {
    const args = context.args;
    const address = args.positionals[0] ?? '';
    const kind = kindOf(text(args, 'kind'));
    const named = text(args, 'env');
    const priorityText = text(args, 'priority');
    const priority = priorityText === undefined ? undefined : Number(priorityText);
    if (priority !== undefined && (!Number.isFinite(priority) || priority < 0 || priority > 1_000)) {
      throw usageError('--priority 要是 0 到 1000 之间的数', 'env add');
    }
    const input = { address, ...(kind === undefined ? {} : { kind }), ...(priority === undefined ? {} : { priority }), label: text(args, 'label') ?? null };

    const parsed = parseRouteInput(input);
    if (!parsed.ok) throw new CliError('invalid_route', parsed.message, { hint: '地址怎么写见 ruddan env add --help' });

    // 这个地址通向谁：直连的读环境描述；SSH 的要人说。
    let environmentId: string;
    let probedName: string | null = null;
    if (parsed.url === null) {
      if (named === undefined) throw usageError('SSH 地址探测不了，要用 --env 说明它通向哪个环境', 'env add');
      environmentId = select(context.state.book.list(), named, '环境', (entry) => entry.name).id;
    } else {
      const result = await describeAddress(address);
      if (!result.descriptor.ok) {
        throw new CliError(result.descriptor.problem === 'malformed' ? 'bad_descriptor' : result.descriptor.problem, `${result.descriptor.message}。${result.descriptor.fix}`);
      }
      environmentId = result.descriptor.descriptor.environmentId;
      probedName = result.descriptor.descriptor.name;
      if (named !== undefined) {
        const wanted = select(context.state.book.list(), named, '环境', (entry) => entry.name);
        if (wanted.id !== environmentId) {
          throw new CliError('wrong_environment', `这个地址背后是「${probedName || environmentId}」，不是你用 --env 指定的「${wanted.name}」`, {
            hint: '地址可能写错了。确认之后去掉 --env 重新运行',
          });
        }
      }
    }

    const { book } = context.state;
    let entry: EnvironmentEntry | null = book.get(environmentId);
    let warnings: string[] = [];
    if (entry === null) {
      entry = book.add({ id: environmentId, name: text(args, 'name') ?? probedName ?? environmentId, routes: [input] });
    } else {
      const added = book.addRoute(environmentId, input);
      warnings = added.warnings;
    }
    context.state.save();
    const saved = entry;
    const paired = thisDevicePaired(context, environmentId);
    return succeed(
      context,
      { environmentId, name: saved.name, created: book.list().length, routes: saved.routes.map((route) => ({ id: route.id, description: describeRoute(route), warnings: routeWarnings(route) })), warnings, paired },
      (value) => {
        context.sink.out(`${pad('环境', 12)}「${value.name}」（${short(value.environmentId)}）`);
        for (const route of value.routes) context.sink.out(`${pad('路由', 12)}${route.description}`);
        for (const warning of value.warnings) context.sink.out(`注意：${warning}`);
      },
      paired
        ? [`可以用了：ruddan --env ${quote(saved.name)} thread list`]
        : [`配对（先在那个环境上运行 ruddan pair create）：ruddan pair redeem <配对码> --url ${address}`],
    );
  },
};

const use: Leaf = {
  path: ['env', 'use'],
  spec: {
    summary: '把一个环境设为当前环境。给它 --env 的命令仍然以 --env 为准。',
    usage: 'env use <环境>',
    flags: {},
    positionals: [{ name: '环境', required: true, help: '标识的前缀，或名字' }],
  },
  async run(context) {
    const entry = select(context.state.book.list(), context.args.positionals[0] ?? '', '环境', (item) => item.name);
    context.state.book.setActive(entry.id);
    context.state.save();
    return succeed(
      context,
      { active: entry.id, name: entry.name, paired: thisDevicePaired(context, entry.id) },
      (value) => context.sink.out(`当前环境   「${value.name}」（${short(value.active)}）${value.paired ? '' : '，还没有配对'}`),
      thisDevicePaired(context, entry.id) ? [`ruddan --env ${quote(entry.name)} thread list`] : [],
    );
  },
};

const rm: Leaf = {
  path: ['env', 'rm'],
  spec: {
    summary: '忘掉一个环境（或者只删它的一条路由），连同这台设备上为它保存的凭据。',
    usage: 'env rm <环境> [--route 路由] [--keep-credential]',
    flags: {
      route: { kind: 'string', value: '路由', help: '只删这一条路由（路由的标识或标签），环境本身留着' },
      'keep-credential': { kind: 'boolean', help: '删环境，但保留这台设备上为它保存的凭据（之后加回地址就能直接用）' },
    },
    positionals: [{ name: '环境', required: true }],
    detail: ['这只影响这台设备。对方仍然记着这台设备；要让它彻底作废，在对方环境上运行 ruddan pair revoke。'],
  },
  async run(context) {
    const { book, credentials } = context.state;
    const entry = select(book.list(), context.args.positionals[0] ?? '', '环境', (item) => item.name);
    const routeSelector = text(context.args, 'route');
    if (routeSelector !== undefined) {
      const route = select(entry.routes, routeSelector, '路由', (item) => item.label ?? null);
      book.removeRoute(entry.id, route.id);
      context.state.save();
      return succeed(context, { environmentId: entry.id, removed: route.id }, () => context.sink.out(`已删路由   ${describeRoute(route)}`));
    }
    const credential = credentials.get(entry.id);
    if (credential !== null && context.args.values.get('keep-credential') !== true) credentials.delete(entry.id);
    book.remove(entry.id);
    context.state.save();
    return succeed(
      context,
      { removed: entry.id, name: entry.name, credentialDeleted: credential !== null && context.args.values.get('keep-credential') !== true },
      (value) => context.sink.out(`已忘掉     环境「${value.name}」${value.credentialDeleted ? '，连同这台设备上为它保存的凭据' : ''}`),
      credential === null
        ? []
        : [`要让这台设备在对方那里也作废，在那个环境上运行：ruddan pair revoke ${credential.deviceId}`],
    );
  },
};

const status: Leaf = {
  path: ['env', 'status'],
  spec: {
    summary: '这次连的是谁、经哪条路由：环境标识、版本、作用域、时钟差。连本机时还给数据目录与远程网关的地址。',
    usage: 'env status',
    flags: {},
  },
  async run(context) {
    return withCaller(context, async (caller) => {
      if (context.target.kind === 'local') {
        const data = { target: 'local' as const, ...((await caller.call('env.status')) as EnvStatus) };
        return succeed(
          context,
          data,
          (value) => {
            context.sink.out(`${pad('环境', 12)}${data.name}（${data.environmentId}）`);
            context.sink.out(`${pad('版本', 12)}${data.version}，线协议第 ${data.protocol} 版`);
            context.sink.out(`${pad('网络访问', 12)}${data.networkAccess ? '已打开' : '关闭（只监听回环地址）'}`);
            if (data.remote !== undefined && data.remote !== null) {
              context.sink.out(`${pad('远程网关', 12)}端口 ${data.remote.port}${data.remote.urls.length > 0 ? `，地址 ${data.remote.urls.join('、')}` : ''}`);
            }
            context.sink.out(`${pad('数据', 12)}${data.dataDir}`);
            context.sink.out(`${pad('启动于', 12)}${formatTime(data.startedAt)}，进程 ${data.pid}`);
          },
          data.networkAccess ? ['别的设备可以连入：ruddan pair create 生成配对码'] : ['要让别的设备连入，先在界面的「共享与访问」里打开「网络访问」'],
        );
      }
      const descriptor = (await caller.call('env.describe')) as { environmentId: string; name: string; version: string; protocol: number; now: number };
      const data = {
        target: context.target.kind === 'address' ? context.target.address : 'environment',
        environmentId: caller.info.environmentId,
        name: descriptor.name,
        version: descriptor.version,
        protocol: descriptor.protocol,
        clockSkewMs: descriptor.now - Date.now(),
        route: caller.info.route,
        scopes: [...caller.info.scopes],
      };
      return succeed(
        context,
        data,
        (value) => {
          context.sink.out(`${pad('环境', 12)}${value.name || '（没有名字）'}（${value.environmentId ?? '—'}）`);
          context.sink.out(`${pad('版本', 12)}${value.version || '未知'}，线协议第 ${value.protocol} 版`);
          context.sink.out(`${pad('路由', 12)}${value.route ?? '—'}`);
          context.sink.out(`${pad('作用域', 12)}${value.scopes.join('、') || '（无）'}`);
          context.sink.out(`${pad('时钟差', 12)}${Math.abs(value.clockSkewMs) < 2_000 ? '基本一致' : `对方比本机${value.clockSkewMs > 0 ? '快' : '慢'} ${Math.round(Math.abs(value.clockSkewMs) / 1_000)} 秒`}`);
        },
      );
    });
  },
};

export const group = {
  summary: '这台设备记得的环境与路由：list 查看，add 加环境或路由，probe 探测地址，use 切换，rm 删掉，status 看这次连的是谁。',
  usage: 'env <list|add|probe|use|rm|status> …',
  detail: ['每条子命令的用法：ruddan env <子命令> --help', '给其他命令加 --env <环境> 就用那个环境，而不是本机。'],
};

export const leaves: Leaf[] = [listCommand, add, probe, use, rm, status];
