/**
 * ruddan pair：配对、认领、看已配对的设备、吊销（FR-RMT-04、05、09、12、19）。
 *
 * 两个方向：
 * - `pair create` 在**要被连的那个环境**上生成配对码（本机，或者你有管理权限的远程环境）。
 * - `pair redeem` 在**另一台设备**上用它换取凭据，从此这台设备可以连那个环境。
 *
 * 配对码与链接只在 `pair create` 的输出里出现一次，不写日志、不进错误信息、不存盘。
 * 认领凭据（等审批时拿到的那张）与长效令牌存进凭据库。
 */
import { hostname } from 'node:os';
import { SCOPES, type DeviceInfo, type DeviceRole, type PairingGrantView, type Scope, type SessionInfo } from '@marina/contracts';
import { formatPairingCode } from '@marina/remote-auth';
import {
  claimDevice,
  pairDevice,
  parseRouteInput,
  type ClaimOutcome,
  type PairOutcome,
  type PendingPairing,
  type RouteKind,
} from '../connect.ts';
import { list, text } from '../args.ts';
import { describeAddress } from '../client.ts';
import type { CommandContext, Leaf } from '../context.ts';
import { withCaller } from '../context.ts';
import { CliError, usageError } from '../errors.ts';
import { formatTime, pad, succeed, untilText } from '../output.ts';

type Paired = Extract<PairOutcome, { status: 'paired' }>;
type CallerOf = { call(method: string, params?: unknown, kind?: 'read' | 'write'): Promise<unknown> };

const ROLE_LABEL: Readonly<Record<DeviceRole, string>> = { viewer: '只读', responder: '可回复', controller: '完全控制' };
const STATE_LABEL: Readonly<Record<DeviceInfo['state'], string>> = { active: '正常', pending: '等审批', revoked: '已吊销' };
const short = (id: string): string => (id.length <= 12 ? id : `${id.slice(0, 12)}…`);

/** 一行「标签   值」。 */
function field(label: string, value: string): string {
  return `${pad(label, 12)}${value}`;
}

/** 把一个地址变成能拨的 RPC 地址。直连路由才有；SSH 路由要走隧道，不能当场连。 */
function dialable(address: string, command: string): { url: string; kind: RouteKind } {
  const parsed = parseRouteInput({ address });
  if (!parsed.ok) throw new CliError('invalid_route', parsed.message, { hint: '地址怎么写见 ruddan env add --help' });
  if (parsed.url === null) {
    throw new CliError('invalid_route', `${command} 不支持 SSH 地址：隧道要由连接器起。先 ruddan env add ${address}，之后用 ruddan --env <名字> 连`);
  }
  return { url: parsed.url, kind: parsed.kind };
}

/** 配对码被拒时给一句该怎么办。其他错误原样带出。 */
function pairingError(error: unknown, url: string): CliError {
  if (error instanceof CliError) return error;
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'pairing_rejected') {
    return new CliError('pairing_rejected', message, { hint: '配对码是一次性的、10 分钟有效。在对方环境上重新运行 ruddan pair create' });
  }
  if (code === 'wrong_environment' || code === 'protocol_mismatch' || code === 'clock_skew' || code === 'bad_descriptor') {
    return new CliError(String(code), message, { hint: '凭据没有发出去。按上面说的改完再试' });
  }
  return new CliError(typeof code === 'string' ? code : 'unreachable', message, {
    hint: `连不上 ${url}：确认对方开着 Ruddan、打开了「网络访问」，并且与这台设备在同一个网络里`,
  });
}

/** 等审批的配对：问一次；wait 为 true 时每两秒问一次，最多两分钟。 */
async function awaitApproval(pending: PendingPairing, url: string, wait: boolean): Promise<Extract<ClaimOutcome, { status: 'paired' }> | null> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const outcome = await claimDevice(pending, { url }).catch((error: unknown) => {
      throw pairingError(error, url);
    });
    if (outcome.status === 'paired') return outcome;
    if (!wait || Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
}

/** 配对成功之后：凭据入库、环境与路由记进环境簿、设为当前环境。返回环境在环境簿里的名字。 */
function rememberPaired(context: CommandContext, paired: Paired, route: { address: string; kind: RouteKind }): string {
  context.state.credentials.put(paired.credential);
  const book = context.state.book;
  const id = paired.credential.environmentId;
  if (book.get(id) === null) {
    book.add({ id, name: paired.environmentName || id, routes: [route] });
  } else {
    try {
      book.addRoute(id, route);
    } catch {
      // 多半是这条路由已经有了。凭据已经入库，路由用环境簿里原来的那些。
    }
  }
  book.setActive(id);
  context.state.save();
  return book.get(id)?.name ?? id;
}

/** 给 --env 用的写法：名字里有空格或特殊字符时加引号。 */
const quote = (value: string): string => (/^[\w.:@/[\]-]+$/.test(value) ? value : JSON.stringify(value));

function pairedReceipt(context: CommandContext, paired: Paired, name: string): number {
  const data = {
    status: 'paired' as const,
    environmentId: paired.credential.environmentId,
    environmentName: name,
    deviceId: paired.credential.deviceId,
    deviceName: paired.credential.deviceName,
    role: paired.device.role,
    scopes: paired.session.scopes,
  };
  return succeed(
    context,
    data,
    (value) => {
      context.sink.out(field('已配对', `环境「${value.environmentName}」（${short(value.environmentId)}）`));
      context.sink.out(field('设备', value.deviceName));
      context.sink.out(field('角色', ROLE_LABEL[value.role]));
      context.sink.out(field('作用域', value.scopes.join('、') || '（无）'));
    },
    [`ruddan --env ${quote(name)} thread list`, 'ruddan env list'],
  );
}

/** 远程网关的地址，给「下一步」用。要 env:read；没有也不要紧，只是提示笼统一些。 */
async function gatewayAddresses(caller: CallerOf): Promise<string[]> {
  return caller
    .call('env.status')
    .then((value) => {
      const remote = (value as { remote?: { port?: number; urls?: string[] } | null } | null)?.remote;
      if (remote === null || typeof remote?.port !== 'number' || !Array.isArray(remote.urls)) return [];
      return remote.urls
        .filter((url): url is string => typeof url === 'string')
        .map((url) => `ws://${url.replace(/^https?:\/\//, '')}:${remote.port}`);
    })
    .catch(() => []);
}

async function listSessions(caller: CallerOf): Promise<{ devices: DeviceInfo[]; sessions: SessionInfo[] }> {
  const value = (await caller.call('session.list')) as Partial<{ devices: DeviceInfo[]; sessions: SessionInfo[] }>;
  return { devices: value.devices ?? [], sessions: value.sessions ?? [] };
}

const create: Leaf = {
  path: ['pair', 'create'],
  spec: {
    summary: '在这个环境上生成一次性配对码（有效期 10 分钟）。在要被连接的那个环境上运行。',
    usage: 'pair create [--role 角色] [--scope 作用域]... [--approval] [--base-url 地址]',
    flags: {
      role: { kind: 'string', value: '角色', help: 'viewer（只读）、responder（可回复）、controller（完全控制）。默认 controller' },
      scope: { kind: 'repeatable', value: '作用域', help: `逐项指定授予什么（可以写多次）。给了就不再按角色取。可选：${SCOPES.join('、')}` },
      approval: { kind: 'boolean', help: '兑换之后，还要这个环境上已有的用户批准这台设备（FR-RMT-12）' },
      'base-url': { kind: 'string', value: '地址', help: '拼配对链接用的界面地址，例如 http://127.0.0.1:47100。省略时：连的是本机就用本机的地址' },
    },
    detail: [
      '配对只能授予你自己在这次连接里持有的作用域的子集（FR-RMT-05）。',
      '配对码只在这一次输出里出现：它等同于密码，不要贴进聊天记录或截图。',
    ],
  },
  async run(context) {
    const args = context.args;
    const role = text(args, 'role') ?? 'controller';
    if (role !== 'viewer' && role !== 'responder' && role !== 'controller') {
      throw usageError(`--role 只能是 viewer、responder 或 controller，不是「${role}」`, 'pair create');
    }
    const scopes = list(args, 'scope') as Scope[];
    for (const scope of scopes) {
      if (!(SCOPES as readonly string[]).includes(scope)) throw usageError(`不认识作用域「${scope}」。可选：${SCOPES.join('、')}`, 'pair create');
    }
    const baseUrl = text(args, 'base-url') ?? (context.target.kind === 'local' ? context.target.baseUrl : undefined);
    return withCaller(context, async (caller) => {
      const grant = (await caller.call(
        'env.pair.create',
        {
          role,
          ...(scopes.length > 0 ? { scopes } : {}),
          ...(args.values.get('approval') === true ? { requireApproval: true } : {}),
          ...(baseUrl === undefined ? {} : { baseUrl }),
        },
        'write',
      )) as PairingGrantView;
      const gateways = await gatewayAddresses(caller);
      const shown = formatPairingCode(grant.code);
      return succeed(
        context,
        {
          id: grant.id,
          code: grant.code,
          url: grant.url,
          expiresAt: grant.expiresAt,
          role: grant.role,
          scopes: grant.scopes,
          requireApproval: grant.requireApproval,
          gateways,
        },
        (value) => {
          context.sink.out(field('配对码', shown));
          context.sink.out(field('链接', value.url ?? '（没有可用的界面地址，用配对码）'));
          context.sink.out(field('有效期', `10 分钟（到 ${formatTime(value.expiresAt)}）`));
          context.sink.out(field('授予', `${ROLE_LABEL[value.role]}：${value.scopes.join('、') || '（什么都不授予）'}`));
          context.sink.out(field('需审批', value.requireApproval ? '是：兑换之后还要在这里批准' : '否'));
        },
        gateways.length === 0
          ? [`在另一台设备上运行：ruddan pair redeem ${shown} --url <对方的远程网关地址，例如 ws://192.168.1.8:47101>（要先在对方打开「网络访问」）`]
          : [
              `在另一台设备上运行：ruddan pair redeem ${shown} --url ${gateways[0] ?? ''}`,
              ...(gateways.length > 1 ? [`连不上时换一个地址：${gateways.slice(1).join('、')}`] : []),
            ],
      );
    });
  },
};

const redeem: Leaf = {
  path: ['pair', 'redeem'],
  spec: {
    summary: '用配对码（或整个配对链接）把这台设备配对到一个环境。在要连过去的那个设备上运行。',
    usage: 'pair redeem <配对码或链接> --url <地址> [--name 设备名] [--wait]',
    flags: {
      name: { kind: 'string', value: '设备名', help: '在对方的「共享与访问」里显示的名字。默认是这台机器的主机名' },
      wait: { kind: 'boolean', help: '需要审批时等着：每两秒问一次，最多两分钟' },
    },
    positionals: [{ name: '配对码或链接', required: true }],
    detail: [
      '连上之后先核对对方是不是 Ruddan、版本对不对、时钟差多少，通过之后才把配对码发过去（FR-SEC-07）。',
      '配对成功后这台设备记住这个环境与这条路由（ruddan env list 能看到），之后 ruddan --env <名字> 就能连它。',
    ],
  },
  async run(context) {
    const args = context.args;
    const code = args.positionals[0] ?? '';
    const address = text(args, 'url');
    if (address === undefined) throw usageError('要用 --url 给出那个环境的地址', 'pair redeem');
    const dial = dialable(address, 'pair redeem');
    const deviceName = (text(args, 'name') ?? `${hostname()} 上的命令行`).slice(0, 64);
    const outcome = await pairDevice({ url: dial.url, code, deviceName }).catch((error: unknown) => {
      throw pairingError(error, dial.url);
    });
    if (outcome.status === 'pending') {
      context.state.credentials.savePending(outcome.pending);
      const approved = await awaitApproval(outcome.pending, dial.url, args.values.get('wait') === true);
      if (approved === null) {
        return succeed(
          context,
          { status: 'pending', environmentId: outcome.pending.environmentId, environmentName: outcome.environmentName, device: outcome.device },
          (value) => {
            context.sink.out(field('状态', '等审批'));
            context.sink.out(field('环境', `「${value.environmentName}」（${short(value.environmentId)}）`));
            context.sink.out(field('设备', value.device.name));
          },
          [`在那个环境的「共享与访问」页里批准「${deviceName}」，然后运行：ruddan pair claim --url ${address}`],
        );
      }
      return pairedReceipt(context, approved, rememberPaired(context, approved, { address, kind: dial.kind }));
    }
    return pairedReceipt(context, outcome, rememberPaired(context, outcome, { address, kind: dial.kind }));
  },
};

const claim: Leaf = {
  path: ['pair', 'claim'],
  spec: {
    summary: '等审批的配对：被批准之后，用认领凭据换取正式凭据。',
    usage: 'pair claim --url <地址> [--wait]',
    flags: {
      wait: { kind: 'boolean', help: '还没批准时等着：每两秒问一次，最多两分钟' },
    },
    detail: ['--url 给当初 ruddan pair redeem --url 用的那个地址。'],
  },
  async run(context) {
    const args = context.args;
    const address = text(args, 'url');
    if (address === undefined) throw usageError('要用 --url 给出当初配对时用的地址', 'pair claim');
    const dial = dialable(address, 'pair claim');
    // 先读环境描述（不发任何凭据），才知道要找哪个环境的认领凭据。
    const probed = await describeAddress(address);
    if (!probed.descriptor.ok) {
      throw new CliError('wrong_environment', `${probed.descriptor.message}。${probed.descriptor.fix}`);
    }
    const id = probed.descriptor.descriptor.environmentId;
    const pending = context.state.credentials.loadPending(id);
    if (pending === null) {
      throw new CliError('not_found', `这台设备没有在环境「${short(id)}」上等审批的配对`, { hint: '重新开始：ruddan pair redeem <配对码> --url <地址>' });
    }
    const approved = await awaitApproval(pending, dial.url, args.values.get('wait') === true);
    if (approved === null) {
      throw new CliError('pending_approval', `环境「${short(id)}」上还没有批准这台设备`, {
        hint: `在那个环境的「共享与访问」页里批准，再运行：ruddan pair claim --url ${address}`,
      });
    }
    return pairedReceipt(context, approved, rememberPaired(context, approved, { address, kind: dial.kind }));
  },
};

const listCommand: Leaf = {
  path: ['pair', 'list'],
  spec: {
    summary: '列出已配对的设备与它们活跃的会话（FR-RMT-09）。在这个环境上、或者有管理权限的设备上运行。',
    usage: 'pair list',
    flags: {},
  },
  async run(context) {
    const listing = await withCaller(context, (caller) => listSessions(caller));
    return succeed(
      context,
      listing,
      (value) => {
        if (value.devices.length === 0) {
          context.sink.out('还没有已配对的设备。生成配对码：ruddan pair create');
          return;
        }
        context.sink.out('设备');
        context.sink.out(`  ${pad('名字', 24)}${pad('角色', 12)}${pad('状态', 10)}${pad('最近连上', 18)}作用域`);
        for (const device of value.devices) {
          const scopes = device.grantedScopes.length === 0 ? '（无）' : `${device.scopes.join('、')}${device.scopes.length === device.grantedScopes.length ? '' : `（授予过 ${device.grantedScopes.join('、')}）`}`;
          context.sink.out(
            `  ${pad(device.name.slice(0, 22), 24)}${pad(ROLE_LABEL[device.role], 12)}${pad(STATE_LABEL[device.state], 10)}${pad(formatTime(device.lastSeenAt), 18)}${scopes}`,
          );
        }
        if (value.sessions.length > 0) {
          context.sink.out('会话');
          context.sink.out(`  ${pad('标识', 16)}${pad('设备', 24)}${pad('闲置到期', 22)}作用域`);
          for (const session of value.sessions) {
            const device = value.devices.find((item) => item.id === session.deviceId);
            context.sink.out(
              `  ${pad(short(session.id), 16)}${pad(device === undefined ? (session.kind === 'guest' ? '访客链接' : '—') : device.name.slice(0, 22), 24)}${pad(untilText(session.idleExpiresAt), 22)}${session.scopes.join('、') || '（无）'}`,
            );
          }
        }
      },
      listing.devices.some((device) => device.state === 'pending') ? ['有设备在等审批：在界面的「共享与访问」页里批准或拒绝'] : [],
    );
  },
};

const revoke: Leaf = {
  path: ['pair', 'revoke'],
  spec: {
    summary: '吊销一个设备、一个会话，或者全部（FR-RMT-09）。吊销立即生效：对方的长连接 5 秒内断开。',
    usage: 'pair revoke <设备|会话|all>',
    flags: {},
    positionals: [{ name: '设备或会话', required: true }],
    detail: ['给设备的标识或名字、会话的标识（都可以只写前缀），或者 all（全部设备）。'],
  },
  async run(context) {
    const selector = context.args.positionals[0] ?? '';
    return withCaller(context, async (caller) => {
      const listing = await listSessions(caller);
      const byPrefix = <T extends { id: string }>(items: T[]): T | null => {
        const exact = items.find((item) => item.id === selector);
        if (exact !== undefined) return exact;
        const prefixed = items.filter((item) => item.id.startsWith(selector));
        if (prefixed.length > 1) throw usageError(`「${selector}」对上了 ${prefixed.length} 个，请多写几位`, 'pair revoke');
        return prefixed[0] ?? null;
      };
      let revoked: string;
      if (selector === 'all') {
        await caller.call('session.revokeAll', {}, 'write');
        revoked = '全部设备';
      } else {
        const device = byPrefix(listing.devices) ?? listing.devices.find((item) => item.name === selector) ?? null;
        if (device !== null) {
          await caller.call('session.revokeDevice', { deviceId: device.id }, 'write');
          revoked = `设备「${device.name}」`;
        } else {
          const session = byPrefix(listing.sessions);
          if (session === null) throw new CliError('not_found', `没有设备或会话「${selector}」`, { hint: '看有哪些：ruddan pair list' });
          await caller.call('session.revoke', { sessionId: session.id }, 'write');
          revoked = '一个会话';
        }
      }
      return succeed(context, { revoked: selector }, () => context.sink.out(field('已吊销', revoked)));
    });
  },
};

/** 新设备需要审批时（FR-RMT-12），在**已有的**设备上批准或拒绝它。 */
function decideLeaf(approve: boolean): Leaf {
  const verb = approve ? 'approve' : 'reject';
  return {
    path: ['pair', verb],
    spec: {
      summary: approve
        ? '批准一台在等审批的新设备。它那边随后运行 ruddan pair claim 就能拿到正式凭据。'
        : '拒绝一台在等审批的新设备。它那边拿不到凭据，要重新配对。',
      usage: `pair ${verb} <设备>`,
      flags: {},
      positionals: [{ name: '设备', required: true, help: '设备的标识或名字（可以只写前缀）' }],
    },
    async run(context) {
      const selector = context.args.positionals[0] ?? '';
      return withCaller(context, async (caller) => {
        const listing = await listSessions(caller);
        const device =
          listing.devices.find((item) => item.id === selector || item.name === selector) ??
          (listing.devices.filter((item) => item.id.startsWith(selector)).length === 1
            ? listing.devices.find((item) => item.id.startsWith(selector)) ?? null
            : null);
        if (device === null) throw new CliError('not_found', `没有设备「${selector}」`, { hint: '看有哪些：ruddan pair list' });
        const before = device.state;
        if (approve) await caller.call('session.approveDevice', { deviceId: device.id }, 'write');
        else await caller.call('session.rejectDevice', { deviceId: device.id }, 'write');
        return succeed(
          context,
          { deviceId: device.id, name: device.name, approved: approve, was: before },
          (value) => context.sink.out(field(approve ? '已批准' : '已拒绝', `设备「${value.name}」`)),
          approve ? [`它那边运行：ruddan pair claim --url <它当初配对时用的地址>`] : [],
        );
      });
    },
  };
}

const approve = decideLeaf(true);
const reject = decideLeaf(false);

export const group = {
  summary: '配对与设备：create 生成配对码，redeem 用它把这台设备配对过去，claim 等审批，approve / reject 审批新设备，list 查看，revoke 吊销。',
  usage: 'pair <create|redeem|claim|approve|reject|list|revoke> …',
  detail: ['每条子命令的用法：ruddan pair <子命令> --help'],
};

export const leaves: Leaf[] = [create, redeem, claim, approve, reject, listCommand, revoke];
