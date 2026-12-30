/**
 * 诊断包（FR-OPS-04）。只导出排查需要的字段，完整路径开关只作用于指定的本机目录和程序路径。
 * 服务端已使用固定诊断文案。这里还要兼容旧主机，并防止版本查询的原始输出进入分享文件。
 */
import { createRedactor, PLACEHOLDER } from '@marina/security-core/redact';
import { usageTotals } from './usage.ts';
import type { DiagnosticsReport, DiscoveryReport, EnvStatus, ProviderFinding, UsageSummary } from '../../lib/transport.ts';

export interface DiagnosticsBundle {
  generatedAt: number;
  /** full：带着本机上的完整路径；redacted：路径只留最后一段。 */
  paths: 'full' | 'redacted';
  environment: EnvStatus;
  adapters: { id: string }[];
  discovery: DiscoveryReport | null;
  diagnostics: DiagnosticsReport | null;
  usage: { source: 'marina'; inputTokens: number; outputTokens: number } | null;
}

const lastSegment = (value: string, separator: string): string => {
  const parts = value.split(separator).filter(Boolean);
  return parts.at(-1) ?? '';
};

/** 以冒号隔开的一串路径（PATH 这种）：每一段各留最后一段。 */
function redactPathList(text: string): string {
  return text.split(':').map((part) => (part === '' ? '' : `…/${lastSegment(part, '/')}`)).join(':');
}

/** 去掉一段文字里的路径：整段就是路径的，或者夹在句子里的（“创建工作树失败：/Users/dev/x/y”）。 */
export function redactPathString(text: string): string {
  // Windows：C:\Users\dev\x
  if (/^[A-Za-z]:\\/.test(text)) return `…\\${lastSegment(text, '\\')}`;
  // 一串以冒号隔开的绝对路径（PATH）；注意别碰时刻（22:00）、网址（http://…）和“类别: 说明”。
  const parts = text.split(':');
  if (parts.length > 1 && parts.every((part) => part === '' || part.startsWith('/') || part.startsWith('~'))) {
    return redactPathList(text);
  }
  // 以 / 或 ~/ 开头的整段就是一条路径（可以带空格，比如 “Application Support”），哪怕只有一段（/marina 这种顶层目录）。
  if (text === '/') return text;
  if (text.startsWith('/') || text.startsWith('~/')) return `…/${lastSegment(text, '/')}`;
  // 夹在句子里的路径：至少两段；前面紧挨着字母、数字、点、冒号或斜杠的不算（那是网址的一部分）。
  return text.replace(/(?<![\w.:/])~?\/[\w.\-@+]+(?:\/[\w.\-@+]+)+/g, (found) => `…/${lastSegment(found, '/')}`);
}

/** 把一份数据里所有路径都去掉目录部分；别的原样保留，不改动传进来的对象。 */
export function redactPaths<T>(value: T): T {
  if (typeof value === 'string') return redactPathString(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactPaths(item)) as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactPaths(item);
    return out as T;
  }
  return value;
}

const redactor = createRedactor();
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const identity = /(?:\b(?:bearer|basic|digest|password|passwd|secret|token|api[_-]?key|username|cookie|authorization)\b|用户名|密码|口令|密钥|令牌|[a-z0-9_]{32,}|\b(?:sk-|gh[pousr]_|github_pat_|glpat-))/i;
const endpoint = /(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|::|\b(?:[a-f\d]{1,4}:){3}|[a-z\d_-]+\.[a-z]{2,}\b|\b[\w.-]+:\d{2,5}\b)/i;
const credentials = /(?:\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\b[\w.-]+:[\w.-]+|\b(?:user|login|host|hostname|ticket|session|pin|code)\s*[:：]\s*\S|配对码\s*[:：]?\s*\d)/i;

/** 旧版的错误可能直接含命令、环境变量、链接或地址。命中时舍弃整段，避免只掩去值的一部分。 */
function message(text: string): string {
  if (typeof text !== 'string' || text.length > 1024 || /[=\\/@?#%\u0000-\u001f]/.test(text) ||
      identity.test(text) || endpoint.test(text) || credentials.test(text) || redactor.redact(text) !== text) return PLACEHOLDER;
  return text;
}

function identifier(text: string): string {
  return typeof text === 'string' && /^[a-z][a-z0-9_-]{0,30}$/i.test(text) && !identity.test(text) &&
    redactor.redact(text) === text ? text : PLACEHOLDER;
}

/** --version 能打印任意内容。只摘取开头的版本号，允许常用的命令名前缀。 */
function version(text: string | null): string | null {
  if (typeof text !== 'string' || text.length > 256) return null;
  const match = /^(?:[a-z][\w-]{0,40}\s+)?v?(\d{1,6}\.\d{1,6}(?:\.\d{1,6})?)(?=$|[\s+-])/i.exec(text.trim());
  return match?.[1] ?? null;
}

function localPath(text: string, full: boolean): string {
  if (typeof text !== 'string' || text.length > 4096) return PLACEHOLDER;
  const windows = /^[a-z]:[\\/]/i.test(text);
  const path = windows ? text.slice(2) : text;
  // 不将 URL、网络共享、带参数的命令行或环境变量当作本机目录。
  if (!windows && !/^~?\/(?!\/)/.test(path)) return PLACEHOLDER;
  if (/[=:?#%&\u0000-\u001f]/.test(path) || /[^\\/]@/.test(path) || /[\\/]{2}/.test(path) || /\s--?\w/.test(path) ||
      identity.test(path) || redactor.redact(path) !== path) return PLACEHOLDER;
  if (full) return text;
  if (/^[\\/](?:Users|home)[\\/][^\\/]+[\\/]?$/i.test(path)) return PLACEHOLDER;
  return redactPathString(windows ? text.replaceAll('/', '\\') : text);
}

function pathList(text: string, full: boolean): string {
  if (typeof text !== 'string' || text.length > 32_768 || /:\/\/|[=@?#\u0000-\u001f]/.test(text)) return PLACEHOLDER;
  const delimiter = /^[a-z]:[\\/]/i.test(text) ? ';' : ':';
  return text.split(delimiter).map(path => path ? localPath(path, full) : '').join(delimiter);
}

function finding(item: ProviderFinding, full: boolean): ProviderFinding {
  const binary = identifier(item.binary);
  if (item.status !== 'found' && item.status !== 'notOnServicePath' && item.status !== 'overrideInvalid') return { binary, status: 'notInstalled' };
  // diagnostics.run 可能已经将路径缩短为程序名。完整路径选项也无法还原已隐藏的目录。
  const path = item.path === '…/' + binary ? item.path : localPath(item.path, full);
  if (item.status !== 'found') return { binary, status: item.status, path };
  return { binary, status: item.status, path, version: version(item.version), loginState: 'unknown',
    ...(item.customPath === true ? { customPath: true } : {}) };
}

function environmentInfo(env: EnvStatus, full: boolean): EnvStatus {
  // 目录授权不包括环境名称、设备身份、远程连接地址或配对参数。仅保留回环地址和监听端口。
  return {
    environmentId: PLACEHOLDER, name: PLACEHOLDER, version: version(env.version) ?? PLACEHOLDER,
    protocol: integer(env.protocol), pid: integer(env.pid), startedAt: integer(env.startedAt), now: integer(env.now),
    host: ['127.0.0.1', '::1', 'localhost'].includes(env.host) ? env.host : PLACEHOLDER,
    port: integer(env.port), networkAccess: env.networkAccess === true,
    remote: env.remote ? { port: integer(env.remote.port), urls: [] } : null,
    dataDir: localPath(env.dataDir, full),
    ...(env.workingDirectory === undefined ? {} : { workingDirectory: localPath(env.workingDirectory, full) }),
  };
}

export function buildDiagnosticsBundle(
  input: Omit<DiagnosticsBundle, 'generatedAt' | 'paths' | 'usage'> &
    { generatedAt?: number; includePaths?: boolean; usage: UsageSummary | null },
): DiagnosticsBundle {
  const { includePaths = false, generatedAt = Date.now(), environment, adapters, discovery, diagnostics, usage } = input;
  const full = includePaths === true;
  // 逐项投影，不透传原始对象。上游扩展字段默认也不会随包导出。
  const bundle: DiagnosticsBundle = {
    generatedAt: integer(generatedAt), paths: full ? 'full' : 'redacted',
    environment: environmentInfo(environment, full),
    adapters: adapters.map(({ id }) => ({ id: identifier(id) })),
    discovery: discovery && {
      checkedAt: integer(discovery.checkedAt),
      servicePath: pathList(discovery.servicePath, full),
      shellPath: discovery.shellPath === null ? null : pathList(discovery.shellPath, full),
      findings: discovery.findings.map(item => finding(item, full)),
    },
    diagnostics: diagnostics && {
      generatedAt: integer(diagnostics.generatedAt),
      stages: diagnostics.stages.map(stage => ({
        id: identifier(stage.id), label: message(stage.label),
        status: ['ok', 'failed', 'unknown', 'skipped'].includes(stage.status) ? stage.status : 'unknown',
        detail: stage.detail === null ? null : message(stage.detail),
        fix: stage.fix === null ? null : message(stage.fix),
      })),
      providers: diagnostics.providers.map(item => finding(item, full)),
      recentErrors: diagnostics.recentErrors.map(({ at, message: text }) => ({ at: integer(at), message: message(text) })),
    },
    usage: null,
  };
  // 即使勾选了完整环境路径，也不能导出外部扫描、模型标识、价格及可据此倒算单价的费用。
  if (usage?.source === 'marina' && !usage.scans) {
    const { input, output } = usageTotals(usage.byProvider);
    if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0) {
      bundle.usage = { source: 'marina', inputTokens: input, outputTokens: output };
    }
  }
  return bundle;
}
