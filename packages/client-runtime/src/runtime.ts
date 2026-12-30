import type { RpcConnection } from './connection.ts';
import type { CursorStore } from './cursor.ts';
import { createDomainState, type DomainState } from './domain.ts';
import { createFreshness, type FreshnessTracker } from './freshness.ts';
import {
  type FreshnessSnapshot,
  type RuntimeNames,
  type TimerClearer,
  type TimerSetter,
  type TransportHealth,
} from './types.ts';

/** 一天在线不足 22 小时的机器标记为「常离线」（FR-RMT-17）。 */
export const OFTEN_OFFLINE_THRESHOLD_SECONDS = 22 * 60 * 60;

/**
 * 环境的对外状态。没有「失败」这一档：连不上、断了线都叫「离线」，
 * 原因写在健康信号里。这样一个环境离线不会被报成连接失败（FR-ENV-12）。
 */
export type EnvironmentState = 'never' | 'connecting' | 'online' | 'offline' | 'closed';

export interface EnvironmentOptions {
  id: string;
  name?: string;
  connection: RpcConnection;
  names?: Partial<RuntimeNames>;
  cursors?: CursorStore;
  now?: () => number;
  setTimer?: TimerSetter;
  clearTimer?: TimerClearer;
  /** 过去一天在线的秒数。外部注入；不传表示不标记。 */
  presence?: { onlineSecondsLastDay: number };
}

export interface Environment {
  readonly id: string;
  readonly name: string;
  readonly connection: RpcConnection;
  readonly domain: DomainState;
  state(): EnvironmentState;
  health(): TransportHealth;
  freshness(): FreshnessSnapshot;
  oftenOffline(): boolean;
  setPresence(onlineSecondsLastDay: number): void;
  dispose(): void;
}

export interface Runtime {
  /** 登记一个环境。各自独立：一个环境离线不影响别的环境加载。 */
  add(options: EnvironmentOptions): Environment;
  remove(id: string): void;
  get(id: string): Environment | null;
  list(): Environment[];
  /** 切换当前环境。 */
  setActive(id: string): void;
  activeId(): string | null;
  dispose(): void;
}

export function mapHealthState(state: TransportHealth['state']): EnvironmentState {
  switch (state) {
    case 'never':
      return 'never';
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'online';
    case 'reconnecting':
      return 'offline';
    case 'closed':
      return 'closed';
  }
}

function createEnvironment(options: EnvironmentOptions): Environment {
  const domain = createDomainState({
    port: options.connection,
    names: options.names,
    cursors: options.cursors,
    now: options.now,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
  });
  const freshness: FreshnessTracker = createFreshness({ engine: domain.engine, now: options.now });
  domain.onChange(() => freshness.noteData());
  options.connection.onStatus((status) => freshness.setConnected(status === 'connected'));
  let onlineSecondsLastDay = options.presence?.onlineSecondsLastDay ?? OFTEN_OFFLINE_THRESHOLD_SECONDS;

  return {
    id: options.id,
    name: options.name ?? options.id,
    connection: options.connection,
    domain,
    state: () => mapHealthState(options.connection.health().state),
    health: () => options.connection.health(),
    freshness: freshness.snapshot,
    oftenOffline: () => onlineSecondsLastDay < OFTEN_OFFLINE_THRESHOLD_SECONDS,
    setPresence: (seconds) => {
      onlineSecondsLastDay = seconds;
    },
    dispose: () => domain.dispose(),
  };
}

/** 多环境运行时：一个客户端同时连着多个环境并在它们之间切换（FR-ENV-07）。 */
export function createRuntime(): Runtime {
  const environments = new Map<string, Environment>();
  let active: string | null = null;

  return {
    add(options) {
      if (environments.has(options.id)) throw new Error(`环境已经登记过了：${options.id}`);
      const environment = createEnvironment(options);
      environments.set(options.id, environment);
      if (active === null) active = options.id;
      return environment;
    },
    remove(id) {
      environments.get(id)?.dispose();
      environments.delete(id);
      if (active === id) active = environments.keys().next().value ?? null;
    },
    get: (id) => environments.get(id) ?? null,
    list: () => [...environments.values()],
    setActive(id) {
      if (!environments.has(id)) throw new Error(`环境没有登记：${id}`);
      active = id;
    },
    activeId: () => active,
    dispose() {
      for (const environment of environments.values()) environment.dispose();
      environments.clear();
      active = null;
    },
  };
}
