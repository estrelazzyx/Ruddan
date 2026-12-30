import { randomUUID } from 'node:crypto';
import { realpathSync, rmdirSync } from 'node:fs';
import { RpcError, type ProviderChoice, type ProviderInstanceCheck, type ProviderInstanceSettings } from '@marina/contracts';
import type { ProviderAdapter } from '@marina/provider-core';
import type { Db } from '../db.ts';
import { invalid, textOf, type Params } from '../params.ts';
import type { Connection } from '../rpc.ts';
import type { ThreadSpec } from '../store.ts';
import { checkIdentityFolders, directoryKey, fields, isolatedEnv, overlaps, profileHome, readConfig, signInCommand, supportsIdentity } from './identity.ts';
import { ProviderInstances } from './instances.ts';
import { nativeIssue } from './native-command.ts';
import type { ProviderPaths } from './paths.ts';
import { createCliProbeRunner, parseVersion, ProbeCache } from './probe.ts';
import type { ProviderInstance } from './types.ts';

const schema = [
  'CREATE TABLE instance_homes (id TEXT PRIMARY KEY REFERENCES provider_instances(id) ON DELETE CASCADE, directory_key TEXT NOT NULL UNIQUE)',
  'CREATE INDEX IF NOT EXISTS thread_instance ON threads(provider_instance_id) WHERE provider_instance_id IS NOT NULL',
];

const flags: Record<string, string[]> = {
  claude: ['--model', '--input-format', '--output-format', '--permission-mode', '--include-partial-messages'],
  codex: ['--model', '--sandbox', '--profile'],
  acp: ['--acp', '--model'],
  opencode: ['--log-level', '--print-logs'],
};

function local(conn: Connection) {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '只能在本机查看和修改实例设置');
  }
}

function instanceOf(row: ProviderInstance, hasThreads: boolean, usedByBot: boolean, usedByTrigger: boolean): ProviderInstanceSettings {
  return {
    id: row.id, driverId: row.driverId, label: row.label, dataDir: row.dataDir!, program: row.program!,
    args: row.args, env: row.env, updatedAt: row.updatedAt, maxConcurrentTurns: row.maxConcurrentTurns,
    referenced: hasThreads || usedByBot || usedByTrigger, ...(usedByBot ? { usedByBot: true } : {}),
    ...(usedByTrigger ? { usedByTrigger: true } : {}),
  };
}

function sameRevision(value: Params, row: ProviderInstance): void {
  if (!Number.isSafeInteger(value.expectedUpdatedAt)) invalid('缺少配置版本');
  if (row.updatedAt !== value.expectedUpdatedAt) throw new RpcError('conflict', '该实例已在另一窗口更新，请刷新后重试');
}

/** 本地管理保存完整配置。配对设备只读取可用于新线程的名称与标识。 */
export class Profiles {
  private readonly db: Db;
  private readonly host: string;
  private readonly instances: ProviderInstances;
  private readonly paths: ProviderPaths;
  private readonly drivers: ReadonlyMap<string, ProviderAdapter>;
  /** 由本机服务装配。只在账号管理时查询，保留对未启用聊天机器人的宿主的支持。 */
  activeTriggerAccounts?: () => ReadonlySet<string>;
  activeBotAccounts?: () => ReadonlySet<string>;
  private readonly names = new Map<string, string>();
  private readonly probing = new Map<string, Promise<ProviderInstanceCheck>>();

  constructor(db: Db, host: string, paths: ProviderPaths, drivers: ReadonlyMap<string, ProviderAdapter>) {
    this.db = db;
    this.host = host;
    this.paths = paths;
    this.drivers = drivers;
    this.instances = new ProviderInstances({ db });
    db.ensureSchema('providers.homes', schema);
    for (const row of this.instances.list()) {
      if (row.dataDir && row.program && supportsIdentity(row.driverId) && !row.secretNames.length && this.key(row.id)) {
        this.names.set(row.id, row.label);
      }
    }
  }

  private key(id: string) {
    return this.db.raw.prepare('SELECT directory_key FROM instance_homes WHERE id=?').get(id)?.directory_key;
  }

  private referenced(id: string) {
    return !!this.db.raw.prepare('SELECT 1 FROM threads WHERE provider_instance_id=? LIMIT 1').get(id);
  }

  label(id: string): string | undefined { return this.names.get(id); }

  find(id: string): ProviderInstance | null {
    return this.names.has(id) ? this.instances.get(id) : null;
  }

  private require(id: string): ProviderInstance {
    const instance = this.find(id);
    if (!instance) throw new RpcError('not_found', '该实例不存在或需要重新配置');
    return instance;
  }

  choices(conn: Connection, params: unknown): { instances: ProviderChoice[] } {
    if (conn.restrictToThread !== undefined) throw new RpcError('permission_denied', '访客不能选择其他实例');
    fields(params, []);
    const instances = this.instances.list().filter(row => this.names.has(row.id) && this.drivers.has(row.driverId))
      .map(({ id, driverId, label }) => ({ id, driverId, label }));
    return { instances };
  }

  settings(conn: Connection, params: unknown) {
    local(conn);
    fields(params, []);
    const referenced = new Set(this.db.raw.prepare('SELECT DISTINCT provider_instance_id AS id FROM threads WHERE provider_instance_id IS NOT NULL')
      .all().map(row => row.id));
    const accounts = this.activeBotAccounts?.();
    const triggerAccounts = this.activeTriggerAccounts?.();
    return { instances: this.instances.list().filter(row => this.names.has(row.id))
      .map(row => instanceOf(row, referenced.has(row.id), !!accounts?.has(row.id), !!triggerAccounts?.has(row.id))) };
  }

  save(conn: Connection, params: unknown) {
    local(conn);
    const p = fields(params, ['id', 'expectedUpdatedAt', 'config']);
    const old = p.id === undefined ? null : this.require(textOf(p, 'id'));
    if (old && this.activeTriggerAccounts?.().has(old.id)) throw new RpcError('conflict', '请先停用使用这个账号的定时任务或 Webhook，再修改账号。');
    if (old) sameRevision(p, old);
    else if (p.expectedUpdatedAt !== undefined) invalid('新实例不能指定旧版本');
    const config = readConfig(p.config);
    const driver = this.drivers.get(config.driverId);
    if (!driver) invalid('此主机未接入该驱动');
    const command = [config.program, ...config.args];
    const launchError = driver.validateLaunch?.(command, config.env) ?? nativeIssue(config.driverId, command, config.env);
    if (launchError) invalid(launchError);
    const referenced = !!old && this.referenced(old.id);
    if (old && old.driverId !== config.driverId) invalid('已有实例不能切换驱动');
    if (old && config.dataDir !== null && config.dataDir !== old.dataDir) {
      throw new RpcError('conflict', '实例的身份目录不可更换，请新建一个独立实例');
    }
    const all = this.instances.list();
    if (all.some(i => i.id !== old?.id && i.label.toLowerCase() === config.label.toLowerCase())) {
      throw new RpcError('conflict', '此名称已用于另一个实例');
    }
    const dir = old?.dataDir ?? profileHome(this.host, config.dataDir, randomUUID());
    try {
      const key = directoryKey(dir);
      if (old && key !== this.key(old.id)) throw new RpcError('conflict', '原身份目录已移动或替换，无法确认身份');
      checkIdentityFolders(config.driverId, dir);
      if (all.some(i => i.id !== old?.id && i.dataDir && (overlaps(dir, i.dataDir) || this.key(i.id) === key))) {
        throw new RpcError('conflict', '请为每个实例指定独立且不重叠的数据目录');
      }
      const input = { ...config, dataDir: dir, secretNames: [] };
      const instance = this.db.transaction(() => {
        const saved = old ? this.instances.update(old.id, input)! : this.instances.create(input);
        if (!old) this.db.raw.prepare('INSERT INTO instance_homes(id,directory_key) VALUES (?,?)').run(saved.id, key);
        else this.invalidate(saved.id);
        return saved;
      });
      this.names.set(instance.id, instance.label);
      return { instance: instanceOf(instance, referenced, !!old && !!this.activeBotAccounts?.().has(old.id), false) };
    } catch (error) {
      // 只撤销本次刚刚分配且仍为空的目录，用户提供的路径从不删除。
      if (!old && !config.dataDir) { try { rmdirSync(dir); } catch { /* 保留非空目录 */ } }
      if (error instanceof RpcError) throw error;
      throw new RpcError('conflict', '无法确认身份目录或保存配置，请检查目录和权限');
    }
  }

  remove(conn: Connection, params: unknown) {
    local(conn);
    const p = fields(params, ['id', 'expectedUpdatedAt']);
    const instance = this.require(textOf(p, 'id'));
    sameRevision(p, instance);
    if (this.activeTriggerAccounts?.().has(instance.id)) throw new RpcError('conflict', '请先停用使用这个账号的定时任务或 Webhook，再移除账号。');
    if (this.activeBotAccounts?.().has(instance.id)) throw new RpcError('conflict', '有机器人正在使用这个账号，请先暂停机器人或为它更换账号。');
    if (this.referenced(instance.id)) throw new RpcError('conflict', '已有线程使用该实例。为保证历史会话可以恢复，已保留配置。');
    this.db.transaction(() => {
      this.invalidate(instance.id);
      this.db.raw.prepare('DELETE FROM instance_homes WHERE id=?').run(instance.id);
      this.instances.delete(instance.id);
    });
    this.names.delete(instance.id);
    return {};
  }

  private invalidate(id: string) {
    // 缓存按实例隔离，只删除已创建的表中的记录。
    if (this.db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_probe_cache'").get()) {
      this.db.raw.prepare('DELETE FROM provider_probe_cache WHERE instance_id=?').run(id);
    }
  }

  private homeOf(row: ProviderInstance): string {
    const dir = row.dataDir;
    try {
      if (dir && realpathSync(dir) === dir && directoryKey(dir) === this.key(row.id)) return dir;
    } catch { /* 不能更换为默认身份 */ }
    throw new RpcError('conflict', '实例的身份目录已移动、替换或无法读取，已停止启动');
  }

  environment(spec: ThreadSpec): Record<string, string> {
    if (!spec.providerInstanceId) throw new Error('缺少实例编号');
    const row = this.require(spec.providerInstanceId);
    if (row.driverId !== spec.driverId) throw new Error('驱动与原实例不符，已停止启动');
    // 已建线程固化创建时的可执行文件、参数和显式的非凭据变量。重启只重新构造基础环境。
    return isolatedEnv(row.driverId, this.homeOf(row), spec.env ?? {});
  }

  /** 仅给本机用户显示可检查、可复制的命令。登录全程在用户自己的终端和官方程序中完成。 */
  async signInCommand(conn: Connection, params: unknown) {
    local(conn);
    const p = fields(params, ['id', 'expectedUpdatedAt']);
    const row = this.require(textOf(p, 'id'));
    sameRevision(p, row);
    const launch = await this.paths.resolve([row.program!]);
    sameRevision(p, this.require(row.id));
    if (!launch) throw new RpcError('not_found', '找不到该实例的程序，请检查名称或绝对路径');
    return { command: signInCommand(row.driverId, this.homeOf(row), launch.command[0]!) };
  }

  async probe(conn: Connection, params: unknown): Promise<ProviderInstanceCheck> {
    local(conn);
    const p = fields(params, ['id', 'refresh']);
    if (p.refresh !== undefined && typeof p.refresh !== 'boolean') invalid('refresh 必须是布尔值');
    const row = this.require(textOf(p, 'id'));
    const launch = await this.paths.resolve([row.program!]);
    if (!launch) throw new RpcError('not_found', '找不到该实例的程序，请检查名称或绝对路径');
    const result = await this.check(row, launch.command[0]!, !!p.refresh);
    if (this.find(row.id)?.updatedAt !== row.updatedAt) throw new RpcError('conflict', '探测期间实例设置已更新，请重试');
    return result;
  }

  /** 核对线程保存的实际程序。换版本后重新读帮助，探测不到则不追加可选参数。 */
  async supportedFlags(spec: ThreadSpec): Promise<string[]> {
    const row = this.require(spec.providerInstanceId!);
    const program = spec.command[0];
    if (!program || row.driverId !== spec.driverId) throw new RpcError('conflict', '实例驱动与线程记录不一致');
    const result = await this.check(row, program, false);
    if (!result.version) return [];
    if (row.driverId === 'opencode' && result.version.startsWith('1.')) {
      throw new RpcError('unsupported', '该实例使用 OpenCode 第 1 代，请改用 OpenCode 2 或通用终端');
    }
    return Object.keys(result.supports).filter(name => result.supports[name]);
  }

  private async check(row: ProviderInstance, binary: string, refresh: boolean) {
    const key = JSON.stringify([row.id, row.updatedAt, binary]);
    const current = this.probing.get(key);
    if (current) return current;
    const promise = this.checkOnce(row, binary, refresh);
    this.probing.set(key, promise);
    try { return await promise; } finally { this.probing.delete(key); }
  }

  private async checkOnce(row: ProviderInstance, binary: string, refresh: boolean): Promise<ProviderInstanceCheck> {
    const home = this.homeOf(row);
    const cli = createCliProbeRunner({ isolated: true, cwd: home, env: isolatedEnv(row.driverId, home, {}) });
    const cache = new ProbeCache({ db: this.db, runner: {
      version: async file => parseVersion(await cli.version(file)),
      help: cli.help,
    } });
    if (refresh) cache.invalidate(row.id);
    const result = await cache.get(row, binary, flags[row.driverId] ?? []).catch(() => {
      throw new RpcError('not_found', '无法探测该实例的程序，请在本机检查程序是否仍然可用');
    });
    const current = this.find(row.id);
    if (current?.updatedAt !== row.updatedAt) {
      cache.invalidate(row.id);
      // 正在启动的线程使用创建时的程序快照。编辑名称或上调并发不撤回已分配的回合。
      if (!current) throw new RpcError('conflict', '探测期间实例已移除，请重试');
    }
    return { version: result.version, checkedAt: result.probedAt, supports: result.supports };
  }
}
