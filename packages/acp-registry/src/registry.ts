import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DEFAULT_EXTRACT_LIMITS, extractArchive, type ExtractLimits, type ExtractedFile } from './archive.ts';
import { planDistribution, platformTarget, type DistributionPlan, type PlatformTarget } from './distribution.ts';
import {
  DEFAULT_DOWNLOAD_LIMITS,
  downloadToFile,
  fetchText,
  systemLookup,
  type DownloadDeps,
  type DownloadLimits,
  type FetchLike,
  type LookupLike,
} from './download.ts';
import { RegistryError, type RegistryErrorReason } from './errors.ts';
import {
  isAgentId,
  MAX_INDEX_BYTES,
  parseRegistryIndex,
  REGISTRY_URL,
  type LaunchPolicy,
  type ParseResult,
  type RejectedEntry,
  type RegistryAgent,
} from './model.ts';
import { thirdPartyNotice } from './notice.ts';
import type {
  AgentListing,
  CacheInfo,
  IndexSource,
  InstalledAgent,
  InstallOutcome,
  InstallPreview,
  LaunchSpec,
  PackageRecipe,
  RegistryDeps,
  RegistryPolicy,
  SchemaDb,
  VerificationResult,
} from './types.ts';

/**
 * ACP 注册表（FR-PRV-09、15）：看目录、经校验地安装、停用与删除，最后给出一个能交给 ACP 驱动的启动规格。
 *
 * 几条不变的线：
 * - 只安装“公布了 SHA-256 的二进制分发”，核对通过才解压。Ruddan 不替用户跑包管理器：npx / uvx 只给出钉死版本的命令。
 * - 安装前必须看过“这是第三方代码”并确认；确认绑定到具体内容，条目变了就作废。
 * - 管理员可以整体禁用；每个装好的智能体也可以单独停用。
 * - 这里不执行任何智能体，也不读取任何凭据。
 */

const RECEIPT_FILE = 'marina-install.json';
const DEFAULT_CONFIRM_TTL_MS = 15 * 60_000;

// 只追加，不改已经发布过的条目。
const SCHEMA: readonly string[] = [
  `CREATE TABLE acp_registry_cache (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    source TEXT NOT NULL,
    url TEXT NOT NULL,
    version TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    text TEXT NOT NULL,
    rejected TEXT NOT NULL
  )`,
  `CREATE TABLE acp_registry_agents (
    agent_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    target TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    archive_url TEXT NOT NULL,
    command TEXT NOT NULL,
    env TEXT NOT NULL,
    manifest TEXT NOT NULL,
    install_dir TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    installed_at INTEGER NOT NULL
  )`,
];

interface CacheRow {
  source: string;
  url: string;
  version: string;
  fetched_at: number;
  text: string;
  rejected: string;
}

interface AgentRow {
  agent_id: string;
  name: string;
  version: string;
  target: string;
  sha256: string;
  archive_url: string;
  command: string;
  env: string;
  manifest: string;
  install_dir: string;
  enabled: number;
  installed_at: number;
}

const SELECT_AGENT = 'SELECT * FROM acp_registry_agents WHERE agent_id = ?';

function toRecord(row: AgentRow): InstalledAgent {
  return {
    agentId: row.agent_id,
    name: row.name,
    version: row.version,
    target: row.target,
    sha256: row.sha256,
    archiveUrl: row.archive_url,
    command: JSON.parse(row.command) as string[],
    env: JSON.parse(row.env) as Record<string, string>,
    enabled: row.enabled !== 0,
    installedAt: row.installed_at,
    installDir: row.install_dir,
    manifest: JSON.parse(row.manifest) as ExtractedFile[],
  };
}

function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(64 * 1024);
  try {
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (length === 0) break;
      hash.update(buffer.subarray(0, length));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** 清单里的路径能不能安全地拼到安装目录下。 */
function manifestPath(root: string, entry: string): string | null {
  const segments = entry.split('/');
  const safe = segments.length > 0 && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'));
  return safe ? join(root, ...segments) : null;
}

function listFiles(root: string, visit: (path: string) => void): void {
  const recurse = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      // 符号链接不算目录：当成一个条目交上去，由调用方判断。
      if (entry.isDirectory()) recurse(path);
      else visit(path);
    }
  };
  recurse(root);
}

export class AcpRegistry {
  private readonly db: SchemaDb;
  private readonly agentsRoot: string;
  private readonly registryUrl: string;
  private readonly launchPolicy: LaunchPolicy;
  private readonly policy: RegistryPolicy;
  private readonly fetcher: FetchLike;
  private readonly lookup: LookupLike;
  private readonly now: () => number;
  private readonly target: PlatformTarget | null;
  private readonly downloadLimits: DownloadLimits;
  private readonly extractLimits: ExtractLimits;
  private readonly confirmTtlMs: number;
  /** 预览时发出去的确认凭据 → 过期时间。只放在内存里：服务重启后要重新预览。 */
  private readonly confirmations = new Map<string, number>();
  private readonly installing = new Set<string>();
  private parsed: { key: string; result: ParseResult } | null = null;

  constructor(deps: RegistryDeps) {
    if (!isAbsolute(deps.dataDir)) throw new Error('数据目录必须是绝对路径');
    this.db = deps.db;
    this.db.ensureSchema('acp_registry', SCHEMA);
    this.agentsRoot = join(deps.dataDir, 'acp-agents');
    this.registryUrl = deps.registryUrl ?? REGISTRY_URL;
    this.launchPolicy = deps.launchPolicy;
    this.policy = deps.policy;
    this.fetcher = deps.fetch ?? ((url, init) => fetch(url, init));
    this.lookup = deps.lookup ?? systemLookup;
    this.now = deps.now ?? Date.now;
    this.target = platformTarget(deps.platform ?? { platform: process.platform, arch: process.arch });
    this.downloadLimits = { ...DEFAULT_DOWNLOAD_LIMITS, ...deps.limits?.download };
    this.extractLimits = { ...DEFAULT_EXTRACT_LIMITS, ...deps.limits?.extract };
    this.confirmTtlMs = deps.confirmTtlMs ?? DEFAULT_CONFIRM_TTL_MS;
  }

  private assertEnabled(): void {
    if (!this.policy.registryAgentsEnabled()) throw new RegistryError('disabled_by_admin', '管理员禁用了 ACP 注册表智能体');
  }

  private cacheRow(): CacheRow | null {
    const row = this.db.raw
      .prepare('SELECT source, url, version, fetched_at, text, rejected FROM acp_registry_cache WHERE id = 1')
      .get() as CacheRow | undefined;
    return row === undefined ? null : row;
  }

  private toInfo(row: CacheRow): CacheInfo {
    return {
      source: row.source as IndexSource,
      url: row.url,
      version: row.version,
      fetchedAt: row.fetched_at,
      rejected: JSON.parse(row.rejected) as RejectedEntry[],
    };
  }

  /** 现在用的是哪一份目录。还没有目录时是 null。 */
  cacheInfo(): CacheInfo | null {
    const row = this.cacheRow();
    return row === null ? null : this.toInfo(row);
  }

  private index(): ParseResult | null {
    const row = this.cacheRow();
    if (row === null) return null;
    const key = `${row.fetched_at}:${row.text.length}`;
    if (this.parsed?.key !== key) {
      this.parsed = { key, result: parseRegistryIndex(row.text, this.launchPolicy) };
    }
    return this.parsed.result;
  }

  /**
   * 导入一份现成的目录文本（离线的、或管理员下发的）。整体不合法就拒绝，原来那份保持不动。
   * 这是不联网的本地操作，管理员禁用时也允许。
   */
  importIndex(text: string, options: { source: IndexSource; url: string }): CacheInfo {
    const result = parseRegistryIndex(text, this.launchPolicy);
    this.db.raw
      .prepare(
        `INSERT INTO acp_registry_cache (id, source, url, version, fetched_at, text, rejected) VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET source = excluded.source, url = excluded.url, version = excluded.version,
           fetched_at = excluded.fetched_at, text = excluded.text, rejected = excluded.rejected`,
      )
      .run(options.source, options.url, result.index.version, this.now(), text, JSON.stringify(result.rejected));
    this.parsed = null;
    const info = this.cacheInfo();
    if (info === null) throw new Error('目录写入后读不回来');
    return info;
  }

  /** 从注册表重新取一份目录，替换现在用的这份。取不到或整体不合法时，原来那份保持不动。 */
  async refresh(): Promise<CacheInfo> {
    this.assertEnabled();
    const { text } = await fetchText(this.registryUrl, this.downloadDeps(MAX_INDEX_BYTES));
    return this.importIndex(text, { source: 'registry', url: this.registryUrl });
  }

  private downloadDeps(maxBytes: number): DownloadDeps {
    return { fetch: this.fetcher, lookup: this.lookup, limits: { ...this.downloadLimits, maxBytes } };
  }

  /** 目录里的智能体，以及每一个在本机能不能用、装没装、能不能装。 */
  list(query = ''): AgentListing[] {
    const result = this.index();
    if (result === null) return [];
    const enabled = this.policy.registryAgentsEnabled();
    const needle = query.trim().toLowerCase();
    const listings: AgentListing[] = [];
    for (const agent of result.index.agents) {
      if (needle !== '' && !`${agent.id} ${agent.name} ${agent.description}`.toLowerCase().includes(needle)) continue;
      const plan = planDistribution(agent, this.target);
      const record = this.record(agent.id);
      let reason: RegistryErrorReason | null = null;
      // 包管理器的分发方式 Ruddan 不代为安装，所以不算“能装”；用户照 plan 里的命令自己装。
      if (!enabled) reason = 'disabled_by_admin';
      else if (plan === null) reason = 'unsupported_platform';
      else if (plan.kind !== 'binary') reason = 'unsupported_distribution';
      else if (plan.sha256 === null) reason = 'checksum_missing';
      listings.push({
        agent,
        plan,
        installed: record !== null,
        enabled: record?.enabled ?? false,
        checksumPublished: plan?.kind === 'binary' ? plan.sha256 !== null : null,
        installable: reason === null,
        reason,
      });
    }
    return listings;
  }

  /** 装好的智能体。 */
  installed(): InstalledAgent[] {
    const rows = this.db.raw.prepare('SELECT * FROM acp_registry_agents ORDER BY rowid').all() as unknown as AgentRow[];
    return rows.map(toRecord);
  }

  private record(agentId: string): InstalledAgent | null {
    const row = this.db.raw.prepare(SELECT_AGENT).get(agentId) as AgentRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  private requireRecord(agentId: string): InstalledAgent {
    const record = this.record(agentId);
    if (record === null) throw new RegistryError('not_installed', `“${agentId}”还没有安装`);
    return record;
  }

  private requireAgent(agentId: string): { agent: RegistryAgent; source: string } {
    const row = this.cacheRow();
    const result = this.index();
    const agent = result?.index.agents.find((candidate) => candidate.id === agentId);
    if (row === null || result === null || agent === undefined) throw new RegistryError('not_found', `目录里没有“${agentId}”`);
    return { agent, source: row.url };
  }

  /**
   * 安装前先看一眼：会下载什么、怎么核对、这是谁发布的。返回的确认凭据交给 install。
   * 装不了的在这里就报出原因：管理员禁用、本机用不了、只有包管理器的分发方式、没有公布校验和。
   */
  previewInstall(agentId: string): InstallPreview {
    const preview = this.buildPreview(agentId);
    this.confirmations.set(preview.confirmToken, this.now() + this.confirmTtlMs);
    return preview;
  }

  /** 同上，但不发确认凭据。install 用它：安装时不能把一份过期的确认续期。 */
  private buildPreview(agentId: string): InstallPreview {
    this.assertEnabled();
    const { agent, source } = this.requireAgent(agentId);
    const plan = planDistribution(agent, this.target);
    if (plan === null) {
      throw new RegistryError('unsupported_platform', `“${agent.name}”没有适用于本机的分发方式`);
    }
    if (plan.kind !== 'binary') {
      throw new RegistryError(
        'unsupported_distribution',
        `“${agent.name}”在本机只有包管理器的分发方式（${plan.package}）。Ruddan 不替用户跑包管理器：请用 packageRecipe 取出命令，自己装好后登记为本地 ACP 命令`,
      );
    }
    if (plan.sha256 === null) {
      throw new RegistryError('checksum_missing', `注册表没有公布“${agent.name}” ${agent.version} 压缩包的 SHA-256。Ruddan 不安装无法核对的第三方代码`);
    }
    const notice = thirdPartyNotice(agent, plan, source);
    return {
      agent,
      target: plan.target,
      archive: plan.archive,
      sha256: plan.sha256,
      cmd: plan.cmd,
      args: plan.args,
      env: plan.env,
      notice,
      confirmToken: notice.fingerprint,
    };
  }

  private locateCommand(filesDir: string, cmd: string): string {
    const path = join(filesDir, ...cmd.split('/'));
    let stat: Stats;
    try {
      stat = lstatSync(path);
    } catch {
      throw new RegistryError('command_missing', `压缩包里没有要运行的程序“${cmd}”`);
    }
    if (!stat.isFile()) throw new RegistryError('command_missing', `压缩包里的“${cmd}”不是普通文件`);
    chmodSync(path, 0o755);
    return path;
  }

  /** 要运行的那个程序还在安装目录里，而且还是普通文件。 */
  private commandIntact(record: InstalledAgent): boolean {
    const command = record.command[0];
    if (command === undefined || !isAbsolute(command)) return false;
    try {
      const root = realpathSync(record.installDir);
      const dir = realpathSync(dirname(command));
      return lstatSync(command).isFile() && (dir === root || dir.startsWith(`${root}${sep}`));
    } catch {
      return false;
    }
  }

  private place(input: {
    agentId: string;
    name: string;
    version: string;
    target: PlatformTarget;
    sha256: string;
    archiveUrl: string;
    cmd: string;
    args: string[];
    env: Record<string, string>;
    manifest: ExtractedFile[];
    installedAt: number;
    filesDir: string;
  }): InstalledAgent {
    const finalDir = join(this.agentsRoot, input.agentId, input.version);
    const parent = dirname(finalDir);
    mkdirSync(parent, { recursive: true });
    // 收据放在安装目录里：脱离数据库也能看出这是从哪里来、核对过什么的。
    writeFileSync(
      join(input.filesDir, RECEIPT_FILE),
      `${JSON.stringify({
        agentId: input.agentId,
        name: input.name,
        version: input.version,
        target: input.target,
        sha256: input.sha256,
        archive: input.archiveUrl,
        installedAt: input.installedAt,
        files: input.manifest.length,
      })}\n`,
    );
    // 一个智能体只保留一个版本：旧的先挪开，新的到位后再删；新的没到位就把旧的放回去。
    let trash: string | null = null;
    if (readdirSync(parent).includes(basename(finalDir))) {
      trash = `${finalDir}.replaced-${randomBytes(8).toString('hex')}`;
      renameSync(finalDir, trash);
    }
    try {
      renameSync(input.filesDir, finalDir);
    } catch (error) {
      if (trash !== null) renameSync(trash, finalDir);
      throw error;
    }
    for (const entry of readdirSync(parent)) {
      if (entry !== basename(finalDir)) rmSync(join(parent, entry), { recursive: true, force: true });
    }
    const record: InstalledAgent = {
      agentId: input.agentId,
      name: input.name,
      version: input.version,
      target: input.target,
      sha256: input.sha256,
      archiveUrl: input.archiveUrl,
      command: [join(finalDir, ...input.cmd.split('/')), ...input.args],
      env: input.env,
      enabled: true,
      installedAt: input.installedAt,
      installDir: finalDir,
      manifest: input.manifest,
    };
    this.db.raw
      .prepare(
        `INSERT INTO acp_registry_agents (agent_id, name, version, target, sha256, archive_url, command, env, manifest, install_dir, enabled, installed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(agent_id) DO UPDATE SET name = excluded.name, version = excluded.version, target = excluded.target,
           sha256 = excluded.sha256, archive_url = excluded.archive_url, command = excluded.command, env = excluded.env,
           manifest = excluded.manifest, install_dir = excluded.install_dir, enabled = 1, installed_at = excluded.installed_at`,
      )
      .run(
        record.agentId,
        record.name,
        record.version,
        record.target,
        record.sha256,
        record.archiveUrl,
        JSON.stringify(record.command),
        JSON.stringify(record.env),
        JSON.stringify(record.manifest),
        record.installDir,
        record.installedAt,
      );
    return record;
  }

  /**
   * 下载、核对 SHA-256、解压、登记。任何一步失败都不留下东西，已装好的旧版本保持原样。
   * 同一个校验和已经装过就直接返回，不重复下载。
   */
  async install(agentId: string, options: { confirmToken: string }): Promise<InstallOutcome> {
    // 管理员禁用、本机用不了、只有包管理器分发、没有公布校验和，都在这里报出原因。
    // 用 buildPreview 而不是 previewInstall：安装这一步不能把确认凭据续期。
    const preview = this.buildPreview(agentId);
    const token = options.confirmToken;
    const expiresAt = this.confirmations.get(token);
    if (token !== preview.confirmToken || expiresAt === undefined || expiresAt < this.now()) {
      throw new RegistryError(
        'confirmation_required',
        '安装注册表里的智能体，要先看过“这是第三方代码”的提示并确认。条目变了或者确认过期了，也要重新确认',
      );
    }
    if (this.installing.has(agentId)) throw new RegistryError('install_in_progress', `“${preview.agent.name}”正在安装`);
    const existing = this.record(agentId);
    if (existing !== null && existing.sha256 === preview.sha256 && this.commandIntact(existing)) {
      this.confirmations.delete(token);
      return { status: 'already-installed', agent: existing };
    }

    this.installing.add(agentId);
    const staging = join(this.agentsRoot, `.staging-${randomBytes(8).toString('hex')}`);
    try {
      mkdirSync(staging, { recursive: true });
      const archivePath = join(staging, 'archive');
      const downloaded = await downloadToFile(preview.archive, archivePath, this.downloadDeps(this.downloadLimits.maxBytes));
      if (downloaded.sha256 !== preview.sha256) {
        throw new RegistryError(
          'checksum_mismatch',
          `压缩包的 SHA-256 是 ${downloaded.sha256}，注册表公布的是 ${preview.sha256}。没有安装任何东西`,
        );
      }
      const filesDir = join(staging, 'files');
      mkdirSync(filesDir);
      const { files } = await extractArchive(archivePath, filesDir, this.extractLimits);
      this.locateCommand(filesDir, preview.cmd);
      rmSync(archivePath);
      const record = this.place({
        agentId,
        name: preview.agent.name,
        version: preview.agent.version,
        target: preview.target,
        sha256: preview.sha256,
        archiveUrl: preview.archive,
        cmd: preview.cmd,
        args: preview.args,
        env: preview.env,
        manifest: files,
        installedAt: this.now(),
        filesDir,
      });
      this.confirmations.delete(token);
      return { status: 'installed', agent: record };
    } catch (error) {
      if (error instanceof RegistryError) throw error;
      throw new RegistryError('io_error', `安装失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.installing.delete(agentId);
      rmSync(staging, { recursive: true, force: true });
    }
  }

  /** 把装好的智能体连同安装目录一起删掉。 */
  remove(agentId: string): boolean {
    if (!isAgentId(agentId)) throw new RegistryError('not_found', '没有这个智能体');
    rmSync(join(this.agentsRoot, agentId), { recursive: true, force: true });
    return this.db.raw.prepare('DELETE FROM acp_registry_agents WHERE agent_id = ?').run(agentId).changes > 0;
  }

  /** 停用或重新启用一个装好的智能体。停用后 launchSpec 拒绝启动，文件留在原处。 */
  setEnabled(agentId: string, enabled: boolean): InstalledAgent {
    const record = this.requireRecord(agentId);
    this.db.raw.prepare('UPDATE acp_registry_agents SET enabled = ? WHERE agent_id = ?').run(enabled ? 1 : 0, agentId);
    return { ...record, enabled };
  }

  /** 装好之后有没有被改动：对一遍安装时的清单，再看有没有多出来的文件。 */
  verifyInstalled(agentId: string): VerificationResult {
    const record = this.requireRecord(agentId);
    const changed: string[] = [];
    const missing: string[] = [];
    const expected = new Set<string>();
    for (const entry of record.manifest) {
      expected.add(entry.path);
      const path = manifestPath(record.installDir, entry.path);
      if (path === null) {
        changed.push(entry.path);
        continue;
      }
      let stat: Stats;
      try {
        stat = lstatSync(path);
      } catch {
        missing.push(entry.path);
        continue;
      }
      if (!stat.isFile() || sha256File(path) !== entry.sha256) changed.push(entry.path);
    }
    const added: string[] = [];
    try {
      listFiles(record.installDir, (path) => {
        const entry = relative(record.installDir, path).split(sep).join('/');
        if (entry !== RECEIPT_FILE && !expected.has(entry)) added.push(entry);
      });
    } catch {
      // 安装目录整个不见了：上面已经把它记成丢失。
    }
    return { ok: changed.length === 0 && missing.length === 0 && added.length === 0, changed, missing, added };
  }

  /** 装好的智能体怎么启动。要核对内容有没有被改过，传 verify。 */
  launchSpec(agentId: string, options: { verify?: boolean } = {}): LaunchSpec {
    this.assertEnabled();
    const record = this.requireRecord(agentId);
    if (!record.enabled) throw new RegistryError('agent_disabled', `“${record.name}”已被停用`);
    if (options.verify === true) {
      const verification = this.verifyInstalled(agentId);
      if (!verification.ok) {
        throw new RegistryError(
          'integrity_failed',
          `“${record.name}”安装之后被改动过：改动 ${verification.changed.length} 个、丢失 ${verification.missing.length} 个、多出 ${verification.added.length} 个文件。请删除后重新安装`,
        );
      }
    }
    if (!this.commandIntact(record)) {
      throw new RegistryError('command_missing', `“${record.name}”要运行的程序不在了：安装目录可能被改动或删除。请重新安装`);
    }
    return {
      source: 'registry',
      thirdParty: true,
      agentId,
      name: record.name,
      version: record.version,
      command: [...record.command],
      env: { ...record.env },
      sha256: record.sha256,
    };
  }

  /** 包管理器分发的命令。只是给用户看的一句话；Ruddan 不运行它。 */
  packageRecipe(agentId: string): PackageRecipe {
    this.assertEnabled();
    const { agent, source } = this.requireAgent(agentId);
    const pkg = agent.distribution.npx ?? agent.distribution.uvx;
    if (pkg === null) throw new RegistryError('unsupported_distribution', `“${agent.name}”没有包管理器的分发方式`);
    const kind: 'npx' | 'uvx' = agent.distribution.npx === null ? 'uvx' : 'npx';
    const plan: DistributionPlan = { kind, package: pkg.package, args: [...pkg.args], env: { ...pkg.env } };
    return {
      source: 'registry',
      thirdParty: true,
      agentId,
      name: agent.name,
      version: agent.version,
      manager: kind,
      package: plan.package,
      command: kind === 'npx' ? ['npx', '--yes', plan.package, ...plan.args] : ['uvx', plan.package, ...plan.args],
      env: { ...plan.env },
      notice: thirdPartyNotice(agent, plan, source),
    };
  }
}
