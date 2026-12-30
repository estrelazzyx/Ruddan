import { RegistryError } from './errors.ts';

/**
 * ACP 注册表的目录：有哪些智能体、各自怎么分发。
 *
 * 这份目录是第三方内容，一律当不可信输入处理：逐项校验、带长度上限；一条坏数据只拒它自己，
 * 不拖垮整份目录，更不让它进到文件路径、命令行或环境变量里。
 * 数据形状照 ACP Registry 公布的格式写，长度上限与包名规则对齐标杆仓库（t3code 的 provider-acp-registry，只读参考）的校验；
 * 2026-12-11 对照过真实注册表的目录（47 条全部通过，见 live-snapshot.test.ts 与 test/fixtures 里的快照）。
 */

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
/** 目录最多 1 MiB。 */
export const MAX_INDEX_BYTES = 1024 * 1024;
export const MAX_AGENTS = 5000;

export interface BinaryTarget {
  /** 压缩包地址。只认不带账号密码的 HTTPS 网址。 */
  archive: string;
  /** 压缩包里要运行的那个程序，相对压缩包的根目录。 */
  cmd: string;
  /** 注册表公布的压缩包 SHA-256。没公布就是 null，这时不安装。 */
  sha256: string | null;
  args: string[];
  env: Record<string, string>;
}

export interface PackageDistribution {
  /** 钉死精确版本的包名：npx 是 `@scope/name@1.2.3`，uvx 是 `name==1.2.3`。不接受范围、latest、网址或本地路径。 */
  package: string;
  args: string[];
  env: Record<string, string>;
}

export interface AgentDistribution {
  /** 键是“系统-架构”，例如 `darwin-aarch64`、`linux-x86_64-musl`。 */
  binary: Readonly<Record<string, BinaryTarget>>;
  npx: PackageDistribution | null;
  uvx: PackageDistribution | null;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  /** 第三方写的说明。只能当纯文本显示。 */
  description: string;
  authors: string[];
  license: string | null;
  licenseUrl: string | null;
  website: string | null;
  repository: string | null;
  /** 图标的 HTTPS 网址。来自注册表，显示时同样当外部资源对待。 */
  icon: string | null;
  distribution: AgentDistribution;
}

export interface RegistryIndex {
  version: string;
  /** 按 id 排好序。 */
  agents: RegistryAgent[];
}

/** 一条没通过校验的条目。只给人看，不参与任何安装或启动。 */
export interface RejectedEntry {
  /** 能读出 id 时才有值。 */
  id: string | null;
  reason: string;
  detail: string;
}

export interface ParseResult {
  index: RegistryIndex;
  rejected: RejectedEntry[];
}

/**
 * 调用方的启动策略：什么样的名字算凭据、什么样的参数带着密钥或会跳过审批。
 * 这里不复制一份规则，规则只有一个出处（`apps/server/src/providers/policy.ts`），经参数交进来。
 */
export interface LaunchPolicy {
  isCredentialLikeName(name: string): boolean;
  findSecretArg(args: readonly string[]): number;
  findApprovalBypassArg(args: readonly string[]): number;
}

const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
/** 版本会成为目录名，所以不能有斜杠，也不能是 `.` 或 `..`。 */
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const PLATFORM_KEY = /^(?:(?:darwin|windows)-(?:aarch64|x86_64)|linux-(?:aarch64|x86_64)(?:-musl)?)$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const UNSAFE_ENV_NAME = /^(?:__proto__|constructor|prototype)$/;
const EXACT_VERSION = 'v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?';
const NPX_PACKAGE = new RegExp(`^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT_VERSION}$`, 'i');
const UVX_PACKAGE = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT_VERSION}$`, 'i');

/** 目录条目的 id 能不能安全地当目录名用。 */
export function isAgentId(value: string): boolean {
  return AGENT_ID.test(value) && !value.endsWith('.');
}

class Invalid extends Error {}

const fail = (detail: string): never => {
  throw new Invalid(detail);
};

const need = (condition: boolean, detail: string): void => {
  if (!condition) fail(detail);
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number, what: string): string {
  if (typeof value !== 'string') return fail(`${what} 必须是字符串`);
  if (value.length === 0 || value.length > max) return fail(`${what} 的长度不合法（要在 1 到 ${max} 之间）`);
  if (value.includes('\0')) return fail(`${what} 里不能有 NUL`);
  return value;
}

function optionalText(value: unknown, max: number, what: string): string | null {
  if (value === undefined || value === null) return null;
  return text(value, max, what);
}

function httpsUrl(value: unknown, what: string): string {
  const raw = text(value, 2048, what);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail(`${what} 不是合法的网址`);
  }
  need(parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '', `${what} 必须是不带账号密码的 HTTPS 网址`);
  need(!/[\s]/.test(raw), `${what} 里不能有空白字符`);
  return raw;
}

function argsList(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > 64) return fail(`${what} 必须是最多 64 项的数组`);
  return value.map((item: unknown, index: number) => {
    const arg = text(item, 1024, `${what} 的第 ${index + 1} 项`);
    need(!/[\r\n]/.test(arg), `${what} 里不能有换行`);
    return arg;
  });
}

function envRecord(value: unknown, what: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) return fail(`${what} 必须是一个对象`);
  const entries = Object.entries(value);
  need(entries.length <= 64, `${what} 最多 64 项`);
  const result: Record<string, string> = {};
  for (const [name, item] of entries) {
    need(ENV_NAME.test(name) && !UNSAFE_ENV_NAME.test(name), `${what} 里的变量名“${name}”不合法`);
    result[name] = text(item, 4096, `${what} 里的“${name}”`);
  }
  return result;
}

function optionalHttpsUrl(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null;
  return httpsUrl(value, what);
}

/**
 * 相对压缩包根目录的路径：不能是绝对路径，不能往上走。
 * Windows 的目标里注册表用反斜杠分隔（真实目录里就有 `.\bin\agent.exe` 这种写法），统一成正斜杠；别的平台不许有反斜杠。
 */
function relativePath(value: unknown, what: string, windows: boolean): string {
  const raw = text(value, 256, what);
  need(!/[\r\n]/.test(raw), `${what} 里不能有换行`);
  need(windows || !raw.includes('\\'), `${what} 里不能有反斜杠`);
  const unified = windows ? raw.replaceAll('\\', '/') : raw;
  need(!unified.startsWith('/'), `${what} 必须是相对路径`);
  const segments = unified.replace(/^(?:\.\/)+/, '').split('/');
  need(segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..'), `${what} 不能是空路径、不能往上走`);
  need(!/^[A-Za-z]:/.test(segments[0] ?? ''), `${what} 里不能有盘符`);
  return segments.join('/');
}

/** 条目里的参数与环境变量要过启动策略：注册表不能借这里塞进密钥，也不能预填跳过审批的参数（平台红线 4）。 */
function checkPolicy(args: readonly string[], env: Readonly<Record<string, string>>, policy: LaunchPolicy, what: string): void {
  for (const name of Object.keys(env)) {
    need(!policy.isCredentialLikeName(name), `${what} 的环境变量“${name}”看起来是凭据。凭据由用户登记，不能写在公开的目录里`);
  }
  const secret = policy.findSecretArg(args);
  need(secret === -1, `${what} 的参数“${args[secret]}”带着密钥。密钥不能放在命令行参数里（FR-PRV-16）`);
  const bypass = policy.findApprovalBypassArg(args);
  need(bypass === -1, `${what} 的参数“${args[bypass]}”会跳过审批。注册表条目不能预填它（FR-PRM-02）`);
}

function parseBinary(value: unknown, policy: LaunchPolicy): Record<string, BinaryTarget> {
  if (!isPlainObject(value)) return fail('distribution.binary 必须是一个对象');
  const result: Record<string, BinaryTarget> = {};
  for (const [platform, item] of Object.entries(value)) {
    const what = `distribution.binary.${platform}`;
    need(PLATFORM_KEY.test(platform), `${what}：这不是认得的“系统-架构”`);
    const windows = platform.startsWith('windows-');
    if (!isPlainObject(item)) return fail(`${what} 必须是一个对象`);
    const checksum = optionalText(item.sha256, 64, `${what}.sha256`);
    need(checksum === null || SHA256.test(checksum), `${what}.sha256 必须是 64 位十六进制`);
    const args = item.args === undefined ? [] : argsList(item.args, `${what}.args`);
    const env = envRecord(item.env, `${what}.env`);
    checkPolicy(args, env, policy, what);
    result[platform] = {
      archive: httpsUrl(item.archive, `${what}.archive`),
      cmd: relativePath(item.cmd, `${what}.cmd`, windows),
      sha256: checksum === null ? null : checksum.toLowerCase(),
      args,
      env,
    };
  }
  // 空对象与“没写”一样：只有包管理器分发的条目可以带着一个空的 binary。
  return result;
}

function parsePackage(value: unknown, kind: 'npx' | 'uvx', policy: LaunchPolicy): PackageDistribution | null {
  if (value === undefined || value === null) return null;
  const what = `distribution.${kind}`;
  if (!isPlainObject(value)) return fail(`${what} 必须是一个对象`);
  const pkg = text(value.package, 256, `${what}.package`);
  need((kind === 'npx' ? NPX_PACKAGE : UVX_PACKAGE).test(pkg), `${what}.package 必须钉死精确版本，例如 ${kind === 'npx' ? 'some-agent@1.2.3' : 'some-agent==1.2.3'}`);
  const args = value.args === undefined ? [] : argsList(value.args, `${what}.args`);
  const env = envRecord(value.env, `${what}.env`);
  checkPolicy(args, env, policy, what);
  return { package: pkg, args, env };
}

function parseAgent(value: unknown, policy: LaunchPolicy): RegistryAgent | RejectedEntry {
  const id = isPlainObject(value) && typeof value.id === 'string' ? value.id : null;
  try {
    if (!isPlainObject(value)) return fail('条目必须是一个对象');
    const agentId = text(value.id, 128, 'id');
    need(isAgentId(agentId), `id“${agentId}”不合法：只能用小写字母、数字、点、下划线与连字符，并以字母或数字开头`);
    const version = text(value.version, 128, 'version');
    need(VERSION.test(version) && !version.endsWith('.'), `version“${version}”不合法`);
    const name = text(value.name, 160, 'name').trim();
    need(name !== '', 'name 不能全是空白');
    const description = optionalText(value.description, 1024, 'description') ?? '';
    const rawAuthors = value.authors === undefined ? [] : value.authors;
    if (!Array.isArray(rawAuthors) || rawAuthors.length > 16) return fail('authors 必须是最多 16 项的数组');
    const distribution = value.distribution;
    if (!isPlainObject(distribution)) return fail('distribution 必须是一个对象');
    const agent: RegistryAgent = {
      id: agentId,
      name,
      version,
      description,
      authors: rawAuthors.map((author: unknown, index: number) => text(author, 256, `authors 的第 ${index + 1} 项`)),
      license: optionalText(value.license, 128, 'license'),
      licenseUrl: optionalHttpsUrl(value.license_url, 'license_url'),
      website: optionalHttpsUrl(value.website, 'website'),
      repository: optionalHttpsUrl(value.repository, 'repository'),
      icon: optionalHttpsUrl(value.icon, 'icon'),
      distribution: {
        binary: distribution.binary === undefined || distribution.binary === null ? {} : parseBinary(distribution.binary, policy),
        npx: parsePackage(distribution.npx, 'npx', policy),
        uvx: parsePackage(distribution.uvx, 'uvx', policy),
      },
    };
    need(
      Object.keys(agent.distribution.binary).length > 0 || agent.distribution.npx !== null || agent.distribution.uvx !== null,
      'distribution 里至少要有一种分发方式',
    );
    return agent;
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { id, reason: 'invalid_entry', detail: error.message };
  }
}

/**
 * 解析并校验一份目录。整体不合法（不是 JSON、太大、没有 agents）时抛错；
 * 个别条目不合法时放进 `rejected`，其余条目照常可用。
 */
export function parseRegistryIndex(source: string, policy: LaunchPolicy): ParseResult {
  if (Buffer.byteLength(source, 'utf8') > MAX_INDEX_BYTES) {
    throw new RegistryError('too_large', `目录超过 ${MAX_INDEX_BYTES} 字节`);
  }
  let root: unknown;
  try {
    root = JSON.parse(source);
  } catch {
    throw new RegistryError('invalid_index', '目录不是合法的 JSON');
  }
  if (!isPlainObject(root)) throw new RegistryError('invalid_index', '目录必须是一个对象');
  if (typeof root.version !== 'string' || root.version === '' || root.version.length > 64) {
    throw new RegistryError('invalid_index', '目录缺少 version');
  }
  if (!Array.isArray(root.agents)) throw new RegistryError('invalid_index', '目录缺少 agents 数组');
  if (root.agents.length > MAX_AGENTS) throw new RegistryError('too_large', `目录里的智能体超过 ${MAX_AGENTS} 个`);

  const agents: RegistryAgent[] = [];
  const rejected: RejectedEntry[] = [];
  const seen = new Set<string>();
  for (const value of root.agents) {
    const parsed = parseAgent(value, policy);
    if ('reason' in parsed) {
      rejected.push(parsed);
      continue;
    }
    if (seen.has(parsed.id)) {
      rejected.push({ id: parsed.id, reason: 'duplicate_id', detail: '同一个 id 出现了多次，只保留第一个' });
      continue;
    }
    seen.add(parsed.id);
    agents.push(parsed);
  }
  agents.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { index: { version: root.version, agents }, rejected };
}
