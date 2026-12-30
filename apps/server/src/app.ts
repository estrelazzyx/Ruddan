import { indexDiagnostics } from './diagnostics.ts';
import { FirstRunStore } from './onboarding/state.ts';
import { UsageService, type UsageServices } from './usage/index.ts';
import { Notifications } from './notifications/index.ts';
import { LocalTelemetry } from './telemetry.ts';
import { AutoMergeQueue } from './auto-merge.ts';
import { PrMonitor } from './pr-watch.ts';
import { terminalRuntime } from './terminal/runtime.ts';
import { delimiter, join, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { PROTOCOL_VERSION, type EnvStatus } from '@marina/contracts';
import type { ProviderAdapter } from '@marina/provider-core';
import { defaultAdapters } from './default-adapters.ts';
import { createNodeAuthService, type AuthService } from '@marina/remote-auth';
import { Db } from './db.ts';
import { LazyShellPath, findOnPath } from './discover.ts';
import { ProviderPaths } from './providers/paths.ts';
import { Profiles } from './providers/profiles.ts';
import { buildChildEnv } from './providers/policy.ts';
import { supportsIdentity } from './providers/identity.ts';
import { defaultProgram, nativeCommand, nativeIssue } from './providers/native-command.ts';
import { loadOrCreateEnvironment } from './env.ts';
import { createTransport } from './http.ts';
import { Inbox } from './inbox/index.ts';
import { KNOWN_AGENT_BINARIES } from './known-agents.ts';
import { Orchestrator } from './orchestrator/index.ts';
import { Permissions } from './permissions/index.ts';
import { Projects } from './projects.ts';
import { RemoteGateway, type GatewayOptions } from './remote/gateway.ts';
import { SqliteAuthStore, pruneAuth } from './remote/store.ts';
import { loadTicketKey } from './remote/ticket-key.ts';
import type { AppContext } from './rpc.ts';
import { SessionRunner } from './sessions.ts';
import { SettingsStore } from './settings.ts';
import { KeepAwake, type PowerOptions } from './power/keep-awake.ts';
import { resolveStaticDir } from './static.ts';
import { VerificationService } from './verification.ts';
import { Store } from './store.ts';
import { Threads } from './threads/index.ts';
import { Workspace } from './workspace/index.ts';
import { ChatBots } from './im/service.ts';
import { workflowEvidence } from './triggers/evidence.ts';
import { TriggerService, type TriggerClock } from './triggers/service.ts';
import { Delegations } from './delegation/service.ts';
import { closeRaces } from './race/methods.ts';

export const VERSION = '0.0.1';
export const DEFAULT_PORT = 47100;
/** 默认只监听回环地址（FR-ENV-05）。 */
export const LOOPBACK = '127.0.0.1';
/** 远程网关的端口与本机监听分开：两个口子互不影响，关掉网络访问时本机界面照常可用。 */
export const DEFAULT_REMOTE_PORT = DEFAULT_PORT + 1;
/** 远程网关默认监听所有网卡。只有用户在设置里开启网络访问之后才会真的监听；测试里必须改成回环地址。 */
// security-allow(public-bind): 仅远程网关使用，networkAccess 默认关闭，设置变更必须二次确认。本机服务始终绑定 LOOPBACK。
export const REMOTE_BIND = '0.0.0.0';

export interface CreateAppOptions {
  usageServices?: UsageServices;
  power?: PowerOptions;
  pushServices?: import('./notifications/push.ts').PushServices;
  dataDir: string;
  /** 已构建的 Web 界面目录；省略或为 null 时服务端返回说明页。 */
  staticDir?: string | null;
  /** 额外放行的 Origin，只用于开发服务器。 */
  extraOrigins?: readonly string[];
  /** 只允许访问需要设备认证的端口，不扩展本机管理端口的来源。 */
  remoteOrigins?: readonly string[];
  adapters?: ReadonlyMap<string, ProviderAdapter>;
  /** 机器人专用的 HTTP 出口，测试注入本机模拟服务。 */
  imFetch?: typeof fetch;
  /** 仅供隔离测试推进时间，不连接系统任务计划。 */
  triggerClock?: TriggerClock;
  /** 自检时查找的智能体程序名。 */
  knownBinaries?: readonly string[];
  version?: string;
  /** 会话闲置后自动回收提供方进程（FR-THR-08）。默认开启，时长取环境级设置。 */
  idleReclaim?: boolean;
  readWatchedPr?: (pr: import('@marina/contracts').PullRequest) => Promise<import('@marina/contracts').PullRequest>;
  /** 远程网关绑定到哪里。测试里必须传回环地址。 */
  remoteBind?: string;
  /** 远程网关的端口。 */
  remotePort?: number;
  /** 远程网关的时钟与定时器，测试里换成假的。 */
  remoteTimers?: Pick<GatewayOptions, 'now' | 'setTimer' | 'clearTimer'>;
}

export interface App {
  getStatus: () => EnvStatus;
  ctx: AppContext;
  orchestrator: Orchestrator;
  runner: SessionRunner;
  settings: SettingsStore;
  /** 配对、会话与访客链接。 */
  auth: AuthService;
  /** 远程网关。默认不监听，跟着设置里的“网络访问”起停。 */
  remote: RemoteGateway;
  listen(port?: number): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
}

/** 这台机器上别的设备可能连得上的地址：局域网与组网网卡，不含回环。只用来给人看。 */
function remoteUrls(port: number): string[] {
  const urls: string[] = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.internal || address.family !== 'IPv4') continue;
      urls.push(`http://${address.address}:${port}`);
    }
  }
  return urls;
}

/** 把各个部分装配成一个可运行的环境。 */
export function createApp(options: CreateAppOptions): App {
  const dataDir = resolve(options.dataDir);
  const identity = loadOrCreateEnvironment(dataDir);
  const keepAwake = new KeepAwake(options.power);
  const adapters = options.adapters ?? defaultAdapters();
  const binaries = options.knownBinaries ?? KNOWN_AGENT_BINARIES;
  const version = options.version ?? VERSION;

  const db = new Db(join(dataDir, 'marina.db'));
  const telemetry = new LocalTelemetry(db, version);
  const settings = new SettingsStore(dataDir, { telemetrySelection: () => telemetry.selection() });
  const store = new Store(db);
  indexDiagnostics(db);
  const terminals = terminalRuntime(db, dataDir, binaries);
  const shellPath = new LazyShellPath();
  const providerPaths = new ProviderPaths(db, binaries, shellPath);
  const profiles = new Profiles(db, dataDir, providerPaths, adapters);
  // 先看服务进程自己的 PATH，再看用户登录 shell 的 PATH（FR-INS-08）。
  const searchPath = async (): Promise<string | undefined> =>
    [process.env.PATH, await shellPath.get()].filter((part): part is string => typeof part === 'string' && part !== '').join(delimiter) ||
    undefined;

  // 领域模块。构造函数里各自建表，所以都在事务之外。
  const projects = new Projects(db);
  const workspace = new Workspace(db, { resolveProgram: async (program) => findOnPath(program, await searchPath()) });
  const threads = new Threads(db, { idleMs: settings.get().idleReclaimMs });
  const permissions = new Permissions(db);
  const inbox = new Inbox(db, {
    store,
    environment: identity,
    approvalOf: (threadId, requestId) => permissions.approvalDetails(threadId, requestId),
  });
  // 配对与设备的数据也在同一个库里；票据密钥存在数据目录里一个只限本用户读的文件里。
  const auth = createNodeAuthService({ store: new SqliteAuthStore(db), ticketKey: loadTicketKey(dataDir) });
  pruneAuth(db, Date.now());

  const usage = new UsageService(db, options.usageServices);
  const orchestrator = new Orchestrator({
    onLimits: (threadId, event) => usage.recordLimits(threadId, event),
    store,
    modules: { workspace, threads, permissions, inbox, projects, profiles },
    hasWorkspaceJob: id => ctx.autoMerge.usesWorkspace(id) || ctx.prWatch.usesWorkspace(id),
    environment: identity,
    settings: () => settings.get(),
    capabilities: (id) => adapters.get(id)?.capabilities,
    hasDriver: (driverId) => adapters.has(driverId),
    validateLaunch: (id, command, env) => adapters.get(id)?.validateLaunch?.(command, env) ??
      (!options.adapters && supportsIdentity(id) ? nativeIssue(id, command, env) : null),
    normalizeCommand: options.adapters ? undefined : nativeCommand,
    defaultProgram,
    resolveCommand: command => providerPaths.resolve(command),
  });
  const runner = new SessionRunner({
    store,
    adapters,
    profiles,
    beginScheduledTurn: id => orchestrator.beginScheduledTurn(id),
    environment: spec => spec.providerInstanceId ? profiles.environment(spec)
      : !options.adapters && supportsIdentity(spec.driverId) ? buildChildEnv(process.env, spec.env ?? {}) : spec.env ?? undefined,
    record: (threadId, event) => orchestrator.recordProviderEvent(threadId, event),
    commit: (threadId, events, state, completion) => orchestrator.commit(threadId, events, state, completion),
    hosted: options.adapters ? undefined : { id: 'pty', prepare: terminals.agentAdapter },
    ensureReady: (threadId) => orchestrator.ensureWorkspaceReady(threadId),
  });
  orchestrator.attach(runner);
  const delegation = new Delegations(orchestrator);
  orchestrator.delegation = delegation;
  workspace.installations.recover();
  orchestrator.recover();
  delegation.recover();
  if (options.idleReclaim !== false) orchestrator.startIdleReclaim();

  const startedAt = Date.now();
  let port = 0;
  const getStatus = (): EnvStatus => ({
    environmentId: identity.id,
    name: identity.name,
    version,
    protocol: PROTOCOL_VERSION,
    now: Date.now(),
    networkAccess: settings.get().networkAccess,
    keepAwakeState: keepAwake.state,
    remote: remote.address === null ? null : { port: remote.address.port, urls: remoteUrls(remote.address.port) },
    workingDirectory: process.cwd(),
    pid: process.pid,
    startedAt,
    dataDir,
    host: LOOPBACK,
    port,
  });

  const verification = new VerificationService(orchestrator, searchPath);
  const bots = new ChatBots(orchestrator, dataDir, options.imFetch ?? fetch);
  profiles.activeBotAccounts = () => bots.repo.activeAccounts();
  const triggers = new TriggerService(orchestrator, dataDir, options.triggerClock, workflowEvidence(orchestrator, verification));
  profiles.activeTriggerAccounts = () => triggers.repo.activeAccounts();
  const ctx: AppContext = {
    bots,
    triggers,
    firstRun: new FirstRunStore(db),
    telemetry,
    usage,
    notifications: new Notifications(orchestrator, auth, settings, options.pushServices),
    terminals,
    autoMerge: new AutoMergeQueue(orchestrator),
    prWatch: new PrMonitor(orchestrator, options.readWatchedPr),
    verification,
    getStatus,
    adapters: () => [...adapters.values()].map((adapter) => ({ id: adapter.id, capabilities: adapter.capabilities })),
    orchestrator,
    projects,
    settings,
    auth,
    providerPaths,
    profiles,
    discover: () => providerPaths.discover(),
  };
  orchestrator.recoverRestores();
  ctx.firstRun.recover(ctx);
  bots.recover();
  triggers.recover();
  telemetry.attach(orchestrator);

  const staticDir = resolveStaticDir(options.staticDir === undefined || options.staticDir === null ? null : options.staticDir);
  const transport = createTransport({ ctx, staticDir, extraOrigins: options.extraOrigins ?? [] });
  const remote = new RemoteGateway({
    ctx,
    staticDir,
    bind: options.remoteBind ?? REMOTE_BIND,
    port: options.remotePort ?? DEFAULT_REMOTE_PORT,
    extraOrigins: [...(options.extraOrigins ?? []), ...(options.remoteOrigins ?? [])],
    ...(options.remoteTimers ?? {}),
  });

  // 网络访问（FR-ENV-05）：默认关着，开着的时候远程网关才监听。设置一改就跟着起停，按先后顺序做，不交叉。
  let syncing: Promise<void> | null = null;
  const syncNetwork = (enabled: boolean): Promise<void> => {
    const step = async (): Promise<void> => {
      if (enabled) await remote.listen();
      else await remote.close();
    };
    syncing = (syncing ?? Promise.resolve()).then(step, step);
    return syncing;
  };
  const unsubscribeSettings = settings.subscribe((next, changed) => {
    if (changed.includes('notifications')) bots.settingsChanged();
    if (changed.includes('worktreeCleanup') || changed.includes('keepDays')) workspace.retention.reconcile(next);
    if (changed.includes('idleReclaimMs')) threads.setIdlePolicy(next.idleReclaimMs);
    if (changed.includes('keepAwake') && transport.server.listening) keepAwake.setEnabled(next.keepAwake === true);
    if (changed.includes('networkAccess')) void syncNetwork(next.networkAccess).catch((error: unknown) => {
      console.error('[marina] 远程网关没能起停：', error instanceof Error ? error.message : error);
    });
  });

  return {
    getStatus,
    ctx,
    orchestrator,
    runner,
    settings,
    auth,
    remote,
    listen: async (requestedPort = DEFAULT_PORT) => {
      if (!options.adapters) {
        await terminals.restoreAgents((id, adapter) => runner.restore(id, adapter))
          .catch(error => console.error('[marina] 智能体终端恢复失败', error));
      }
      const local = await new Promise<{ port: number; url: string }>((setPort, reject) => {
        const onError = (error: Error): void => reject(error);
        transport.server.once('error', onError);
        transport.server.listen(requestedPort, LOOPBACK, () => {
          transport.server.removeListener('error', onError);
          const address = transport.server.address();
          port = typeof address === 'object' && address !== null ? address.port : requestedPort;
          setPort({ port, url: `http://${LOOPBACK}:${port}` });
        });
      });
      // 开着网络访问的话，远程网关跟着起来。它起不来（比如端口被占）不拖累本机界面，如实记一笔。
      ctx.prWatch.start();
      ctx.notifications.start();
      keepAwake.setEnabled(settings.get().keepAwake === true);
      workspace.retention.start(orchestrator);
      if (settings.get().networkAccess) {
        await syncNetwork(true).catch((error: unknown) => {
          console.error('[marina] 远程网关没能启动，别的设备连不上（本机不受影响）：', error instanceof Error ? error.message : error);
        });
      }
      return local;
    },
    close: async () => {
      unsubscribeSettings();
      orchestrator.waits.close();
      telemetry.close();
      threads.reclaimer.stop();
      ctx.prWatch.close();
      // 在第一次等待前就取消旧主机的推送，避免停机期间刚读完凭据的任务继续发送。
      await Promise.all([closeRaces(ctx), ctx.notifications.close(), bots.close(), triggers.close(), keepAwake.close(), workspace.retention.close(), ctx.usage.close(), orchestrator.closeChanges(),
        workspace.installations.close()]);
      await delegation.close();
      await ctx.autoMerge.close();
      await verification.close();
      runner.killAll();
      await remote.close();
      remote.dispose();
      await transport.close();
      await ctx.terminals.close();
      db.close();
    },
  };
}
