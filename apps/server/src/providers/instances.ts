import { randomUUID } from 'node:crypto';
import { basename, isAbsolute } from 'node:path';
import type { Db } from '../db.ts';
import { findApprovalBypassArg, findSecretArg, isCredentialLikeName } from './policy.ts';
import type { NewProviderInstance, ProviderInstance, ProviderInstancePatch } from './types.ts';

// 只追加，不改已经发布过的条目。
const SCHEMA: readonly string[] = [
  `CREATE TABLE provider_instances (
    id TEXT PRIMARY KEY,
    driver_id TEXT NOT NULL,
    label TEXT NOT NULL,
    data_dir TEXT,
    env TEXT NOT NULL,
    args TEXT NOT NULL,
    secret_names TEXT NOT NULL,
    max_concurrent_turns INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // 追加：实例记下自己运行哪个程序（给终端宿主判断前台进程是不是智能体的程序用）。老数据库打开时自动补上这一列。
  `ALTER TABLE provider_instances ADD COLUMN program TEXT`,
];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface InstanceRow {
  id: string;
  driver_id: string;
  label: string;
  program: string | null;
  data_dir: string | null;
  env: string;
  args: string;
  secret_names: string;
  max_concurrent_turns: number;
  created_at: number;
  updated_at: number;
}

const SELECT = 'SELECT * FROM provider_instances';

function toInstance(row: InstanceRow): ProviderInstance {
  return {
    id: row.id,
    driverId: row.driver_id,
    label: row.label,
    program: row.program,
    dataDir: row.data_dir,
    env: JSON.parse(row.env) as Record<string, string>,
    args: JSON.parse(row.args) as string[],
    secretNames: JSON.parse(row.secret_names) as string[],
    maxConcurrentTurns: row.max_concurrent_turns,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isPlainObject(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 检查一份实例配置。有问题时返回给人看的原因，没有问题时返回 null。 */
export function validateInstance(input: NewProviderInstance): string | null {
  if (typeof input.driverId !== 'string' || input.driverId.trim() === '') return '驱动标识不能为空';
  if (typeof input.label !== 'string') return '名字必须是字符串';
  if (input.program !== undefined && input.program !== null) {
    if (typeof input.program !== 'string') return '程序必须是字符串';
    if (input.program.length > 1024 || /[\0\r\n]/.test(input.program)) return '程序名不合法：不能有换行，也不能超过 1024 个字符';
  }
  if (input.dataDir !== null && (typeof input.dataDir !== 'string' || !isAbsolute(input.dataDir))) {
    return '数据目录必须是绝对路径';
  }
  if (!isPlainObject(input.env)) return '环境变量必须是一个对象';
  for (const [name, value] of Object.entries(input.env)) {
    if (!ENV_NAME.test(name)) return `环境变量名不合法：${name}`;
    if (typeof value !== 'string' || value.includes('\0')) return `环境变量“${name}”的值不合法`;
    if (isCredentialLikeName(name)) {
      return `环境变量“${name}”看起来是凭据。请把它登记为密钥（secretNames），不要直接配成环境变量`;
    }
  }
  if (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string')) {
    return '启动参数必须是字符串数组';
  }
  for (const arg of input.args) {
    if (arg.includes('\0') || arg.includes('\n') || arg.includes('\r')) return '启动参数里不能有换行';
  }
  const secretArg = findSecretArg(input.args);
  if (secretArg !== -1) {
    return `第 ${secretArg + 1} 个启动参数带着密钥。请使用官方程序的登录或密钥配置。`;
  }
  const bypassArg = findApprovalBypassArg(input.args);
  if (bypassArg !== -1) {
    return `启动参数“${input.args[bypassArg]}”会跳过审批。实例的默认参数里不能有它；需要完全访问时，在线程里按模式选择`;
  }
  if (!Array.isArray(input.secretNames)) return '密钥名必须是字符串数组';
  for (const name of input.secretNames) {
    if (typeof name !== 'string' || !ENV_NAME.test(name)) return `密钥名不合法：${name}`;
  }
  if (!Number.isInteger(input.maxConcurrentTurns) || input.maxConcurrentTurns < 1) {
    return '并发回合上限必须是不小于 1 的整数';
  }
  return null;
}

/** 提供方实例的登记表。每个实例的设置各自保存，改一个不影响同一个驱动下的其他实例（FR-PRV-03）。 */
export class ProviderInstances {
  private readonly db: Db;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(deps: { db: Db; now?: () => number; newId?: () => string }) {
    this.db = deps.db;
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.db.ensureSchema('providers', SCHEMA);
  }

  create(input: NewProviderInstance): ProviderInstance {
    const error = validateInstance(input);
    if (error !== null) throw new Error(error);
    const at = this.now();
    const instance: ProviderInstance = {
      id: this.newId(),
      driverId: input.driverId,
      label: input.label.trim() || input.driverId,
      program: input.program?.trim() || null,
      dataDir: input.dataDir,
      env: { ...input.env },
      args: [...input.args],
      secretNames: [...new Set(input.secretNames)],
      maxConcurrentTurns: input.maxConcurrentTurns,
      createdAt: at,
      updatedAt: at,
    };
    this.db.raw
      .prepare(
        'INSERT INTO provider_instances (id, driver_id, label, program, data_dir, env, args, secret_names, max_concurrent_turns, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        instance.id,
        instance.driverId,
        instance.label,
        instance.program,
        instance.dataDir,
        JSON.stringify(instance.env),
        JSON.stringify(instance.args),
        JSON.stringify(instance.secretNames),
        instance.maxConcurrentTurns,
        instance.createdAt,
        instance.updatedAt,
      );
    return instance;
  }

  get(id: string): ProviderInstance | null {
    const row = this.db.raw.prepare(`${SELECT} WHERE id = ?`).get(id) as InstanceRow | undefined;
    return row === undefined ? null : toInstance(row);
  }

  /** 按创建顺序排列。同一毫秒里建的实例也分得出先后。 */
  list(driverId?: string): ProviderInstance[] {
    const rows =
      driverId === undefined
        ? (this.db.raw.prepare(`${SELECT} ORDER BY rowid`).all() as unknown as InstanceRow[])
        : (this.db.raw.prepare(`${SELECT} WHERE driver_id = ? ORDER BY rowid`).all(driverId) as unknown as InstanceRow[]);
    return rows.map(toInstance);
  }

  /** 改一部分设置。实例不存在时返回 null。 */
  update(id: string, patch: ProviderInstancePatch): ProviderInstance | null {
    const current = this.get(id);
    if (current === null) return null;
    const merged: NewProviderInstance = {
      driverId: patch.driverId ?? current.driverId,
      label: patch.label ?? current.label,
      program: patch.program === undefined ? current.program : patch.program,
      dataDir: patch.dataDir === undefined ? current.dataDir : patch.dataDir,
      env: patch.env ?? current.env,
      args: patch.args ?? current.args,
      secretNames: patch.secretNames ?? current.secretNames,
      maxConcurrentTurns: patch.maxConcurrentTurns ?? current.maxConcurrentTurns,
    };
    const error = validateInstance(merged);
    if (error !== null) throw new Error(error);
    const at = Math.max(this.now(), current.updatedAt + 1);
    this.db.raw
      .prepare(
        'UPDATE provider_instances SET driver_id = ?, label = ?, program = ?, data_dir = ?, env = ?, args = ?, secret_names = ?, max_concurrent_turns = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        merged.driverId,
        merged.label.trim() || merged.driverId,
        merged.program?.trim() || null,
        merged.dataDir,
        JSON.stringify(merged.env),
        JSON.stringify(merged.args),
        JSON.stringify(merged.secretNames),
        merged.maxConcurrentTurns,
        at,
        id,
      );
    return this.get(id);
  }

  delete(id: string): boolean {
    return this.db.raw.prepare('DELETE FROM provider_instances WHERE id = ?').run(id).changes > 0;
  }
}

/**
 * 登记过的实例各自运行哪个程序：只取最后一段名字，去重、排好序。
 * 给终端宿主判断“用户终端里的前台进程是不是智能体的程序”用。名单来自登记过的实例，不写死任何厂商名（DP-3）。
 * 没写程序的实例不列进去；一个都没有时返回空数组，调用方按“一律不是”处理。
 */
export function registeredAgentPrograms(instances: ProviderInstances): string[] {
  const names = new Set<string>();
  for (const instance of instances.list()) {
    if (instance.program !== null) names.add(basename(instance.program));
  }
  return [...names].sort();
}
