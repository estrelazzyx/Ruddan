/**
 * 环境簿：客户端记得哪些环境、每个环境有哪些路由、当前用的是哪一个（FR-ENV-07、FR-RMT-08、18）。
 *
 * **它会整份落盘，所以不含任何秘密。** 令牌与设备私钥在凭据库里（credential.ts），按环境存；
 * 环境簿里只有环境标识、名字与路由，而路由的地址按规矩带不了凭据（route.ts）。
 *
 * 环境的标识是对方自报的那一个（env.describe），不是地址：地址只是到达方式，会变；
 * 标识在重启与换网络地址之后保持不变（FR-ENV-02）。连接器每次握手都拿它核对对方（verify.ts）。
 *
 * 格式带版本号。认不出来的版本整份拒收，不猜着读，也不覆盖。
 */
import { buildRoute, checkRoute, describeRoute, parseRouteInput, routeWarnings } from './route.ts';
import { ConnectError, type EnvironmentEntry, type Route, type RouteInput } from './types.ts';

export const BOOK_FORMAT = 'marina-environments';
export const BOOK_VERSION = 1;

/** 落盘时一条路由的样子：与环境簿里的 Route 相同，只是不带 environmentId（它在外面那一层）。 */
export interface StoredRoute {
  id: string;
  kind: Route['kind'];
  url: string | null;
  ssh?: Route['ssh'];
  priority?: number;
  label?: string | null;
}

export interface AddRouteResult {
  route: Route;
  /** 存下来之前给人看的提醒，例如「这条路由是明文的」。空数组表示没什么要提醒的。 */
  warnings: string[];
}

export interface EnvironmentBook {
  list(): EnvironmentEntry[];
  get(id: string): EnvironmentEntry | null;
  /** 加一个环境。id 是对方自报的环境标识。已经有过就报错：同一个环境不该登记两遍。 */
  add(input: { id: string; name?: string; routes?: RouteInput[] }): EnvironmentEntry;
  remove(id: string): boolean;
  /** 给环境加一条路由。地址不合法、或者已经有了，就报错，不悄悄丢。 */
  addRoute(environmentId: string, input: RouteInput): AddRouteResult;
  removeRoute(environmentId: string, routeId: string): boolean;
  /** 改优先级；null 表示回到按类型的默认值。 */
  setPriority(environmentId: string, routeId: string, priority: number | null): boolean;
  rename(id: string, name: string): boolean;
  activeId(): string | null;
  /** 切换当前环境。删掉当前环境之后自动换到剩下的第一个。 */
  setActive(id: string): void;
  serialize(): string;
  /** 读回来的时候被丢掉的东西及原因。空数组表示整份都读进来了。 */
  warnings(): string[];
  /** 环境或路由变了之后调用。落盘由调用方在这里做。 */
  onChange(handler: () => void): () => void;
}

export interface EnvironmentBookOptions {
  /** 以前存下来的那一整份。 */
  serialized?: string | null;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const storageError = (detail: string): ConnectError => new ConnectError('storage', `环境簿${detail}`, true);

function asStoredRoute(value: unknown): StoredRoute | null {
  if (!isRecord(value)) return null;
  const { id, kind, url, ssh, priority, label } = value;
  if (typeof id !== 'string' || id === '') return null;
  if (kind !== 'lan' && kind !== 'tailnet' && kind !== 'public' && kind !== 'ssh') return null;
  if (url !== null && typeof url !== 'string') return null;
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isFinite(priority))) return null;
  if (label !== undefined && label !== null && typeof label !== 'string') return null;
  return {
    id,
    kind,
    url: url as string | null,
    ...(isRecord(ssh) ? { ssh: ssh as unknown as StoredRoute['ssh'] } : {}),
    ...(priority === undefined ? {} : { priority }),
    label: typeof label === 'string' ? label : null,
  };
}

/** 把存下来的一整份读回来。认不出来就整份拒收；个别路由不对只丢那一条，并写进 warnings。 */
export function parseBook(text: string, warnings: string[] = []): { active: string | null; environments: EnvironmentEntry[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw storageError('不是合法的 JSON。它不会被覆盖：请把它移开再启动');
  }
  if (!isRecord(parsed) || parsed['format'] !== BOOK_FORMAT) {
    throw storageError('的格式不认识。它不会被覆盖：请把它移开再启动');
  }
  if (parsed['version'] !== BOOK_VERSION) {
    throw storageError(`是第 ${String(parsed['version'])} 版，这里只认第 ${BOOK_VERSION} 版。请升级客户端，或者把旧文件换成新格式`);
  }
  if (!Array.isArray(parsed['environments'])) throw storageError('里没有环境列表');
  const environments: EnvironmentEntry[] = [];
  for (const raw of parsed['environments']) {
    if (!isRecord(raw) || typeof raw['id'] !== 'string' || raw['id'] === '') {
      warnings.push('环境簿里有一条没有标识的环境，没有读进来');
      continue;
    }
    const routes: Route[] = [];
    for (const rawRoute of Array.isArray(raw['routes']) ? raw['routes'] : []) {
      const stored = asStoredRoute(rawRoute);
      if (stored === null) {
        warnings.push(`环境「${String(raw['name'] ?? raw['id'])}」有一条内容残缺的路由，没有读进来`);
        continue;
      }
      const check = checkRoute(stored);
      if (!check.ok) {
        warnings.push(`环境「${String(raw['name'] ?? raw['id'])}」的一条路由没有读进来：${check.message}`);
        continue;
      }
      routes.push({ ...stored, environmentId: raw['id'], label: stored.label ?? null });
    }
    environments.push({
      id: raw['id'],
      name: typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : raw['id'],
      routes,
      addedAt: typeof raw['addedAt'] === 'number' && Number.isFinite(raw['addedAt']) ? raw['addedAt'] : 0,
    });
  }
  const active = typeof parsed['active'] === 'string' ? parsed['active'] : null;
  return { active, environments };
}

/** 路由的身份：同一条路由不登记两遍。 */
const routeKey = (route: Pick<Route, 'kind' | 'url' | 'ssh'>): string => {
  if (route.kind === 'ssh' && route.ssh !== undefined) {
    return `ssh|${route.ssh.user ?? ''}@${route.ssh.host}|${route.ssh.port ?? 22}`;
  }
  return `${route.kind}|${route.url ?? ''}`;
};

export function createEnvironmentBook(options: EnvironmentBookOptions = {}): EnvironmentBook {
  const now = options.now ?? Date.now;
  const warnings: string[] = [];
  let active: string | null = null;
  const environments = new Map<string, EnvironmentEntry>();
  const changeHandlers = new Set<() => void>();

  if (options.serialized !== undefined && options.serialized !== null && options.serialized.trim() !== '') {
    const parsed = parseBook(options.serialized, warnings);
    for (const entry of parsed.environments) environments.set(entry.id, entry);
    active = parsed.active !== null && environments.has(parsed.active) ? parsed.active : (environments.keys().next().value ?? null);
  }

  const changed = (): void => {
    for (const handler of changeHandlers) handler();
  };

  const mustGet = (id: string, what = '环境'): EnvironmentEntry => {
    const entry = environments.get(id);
    if (entry === undefined) throw new ConnectError('not_found', `没有这个${what}：${id}`, true);
    return entry;
  };

  /** 解析一条路由并核对它在这个环境里没有重复。不对就报错，什么都不改。 */
  const prepareRoute = (entry: EnvironmentEntry, input: RouteInput): { route: Route; warnings: string[] } => {
    const parsed = parseRouteInput(input);
    if (!parsed.ok) throw new ConnectError('invalid_route', parsed.message, true);
    const route = buildRoute(entry.id, parsed, input);
    const check = checkRoute(route);
    if (!check.ok) throw new ConnectError('invalid_route', check.message, true);
    const duplicate = entry.routes.find((existing) => routeKey(existing) === routeKey(route));
    if (duplicate !== undefined) {
      throw new ConnectError('conflict', `这个环境已经有这条路由了：${describeRoute(duplicate)}`, true);
    }
    // 标识只在一本环境簿里保证不重复。
    let candidate = route;
    while (entry.routes.some((existing) => existing.id === candidate.id)) {
      candidate = { ...candidate, id: buildRoute(entry.id, parsed, input).id };
    }
    return { route: candidate, warnings: routeWarnings(candidate) };
  };

  const storeRoute = (route: Route): StoredRoute => ({
    id: route.id,
    kind: route.kind,
    url: route.url,
    ...(route.ssh === undefined ? {} : { ssh: route.ssh }),
    ...(route.priority === undefined ? {} : { priority: route.priority }),
    label: route.label ?? null,
  });

  return {
    list: () => [...environments.values()].map((entry) => ({ ...entry, routes: entry.routes.map((route) => ({ ...route })) })),

    get: (id) => {
      const entry = environments.get(id);
      return entry === undefined ? null : { ...entry, routes: entry.routes.map((route) => ({ ...route })) };
    },

    add(input) {
      if (input.id.trim() === '') throw new ConnectError('invalid_route', '环境标识不能是空的', true);
      if (environments.has(input.id)) throw new ConnectError('conflict', `这个环境已经登记过了：${environments.get(input.id)?.name ?? input.id}`, true);
      const entry: EnvironmentEntry = { id: input.id, name: input.name?.trim() || input.id, routes: [], addedAt: now() };
      // 先全部核对，再一起放进去：不会出现加了一半的环境。
      const prepared = (input.routes ?? []).map((routeInput) => prepareRoute(entry, routeInput));
      entry.routes = prepared.map((item) => item.route);
      environments.set(entry.id, entry);
      if (active === null) active = entry.id;
      changed();
      return { ...entry, routes: entry.routes.map((route) => ({ ...route })) };
    },

    remove(id) {
      if (!environments.delete(id)) return false;
      if (active === id) active = environments.keys().next().value ?? null;
      changed();
      return true;
    },

    addRoute(environmentId, input) {
      const entry = mustGet(environmentId);
      const prepared = prepareRoute(entry, input);
      entry.routes.push(prepared.route);
      changed();
      return prepared;
    },

    removeRoute(environmentId, routeId) {
      const entry = mustGet(environmentId);
      const index = entry.routes.findIndex((route) => route.id === routeId);
      if (index < 0) return false;
      entry.routes.splice(index, 1);
      changed();
      return true;
    },

    setPriority(environmentId, routeId, priority) {
      const entry = mustGet(environmentId);
      const route = entry.routes.find((item) => item.id === routeId);
      if (route === undefined) throw new ConnectError('not_found', '没有这条路由', true);
      if (priority === null) delete route.priority;
      else route.priority = priority;
      changed();
      return true;
    },

    rename(id, name) {
      const entry = mustGet(id);
      const trimmed = name.trim();
      if (trimmed === '') throw new ConnectError('invalid_route', '名字不能是空的', true);
      entry.name = trimmed.slice(0, 80);
      changed();
      return true;
    },

    activeId: () => active,

    setActive(id) {
      mustGet(id);
      active = id;
      changed();
    },

    serialize() {
      const file = {
        format: BOOK_FORMAT,
        version: BOOK_VERSION,
        active,
        environments: [...environments.values()].map((entry) => ({
          id: entry.id,
          name: entry.name,
          addedAt: entry.addedAt,
          routes: entry.routes.map(storeRoute),
        })),
      };
      return `${JSON.stringify(file, null, 2)}\n`;
    },

    warnings: () => [...warnings],

    onChange(handler) {
      changeHandlers.add(handler);
      return () => {
        changeHandlers.delete(handler);
      };
    },
  };
}
