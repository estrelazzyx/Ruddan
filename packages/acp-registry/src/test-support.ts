import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import type { FetchLike, LookupLike } from './download.ts';
import type { LaunchPolicy } from './model.ts';
import type { SchemaDb } from './types.ts';

/**
 * 只给本包的测试用的东西：启动策略的桩、tar 打包器、目录条目的样板、内存数据库、假的下载。
 * 测试全程不联网、不启动任何智能体。
 */

/**
 * 启动策略的桩。真实的规则只有一处（`apps/server/src/providers/policy.ts`），
 * 这里只模仿形状；注册表与真实规则合不合，由那边目录里的集成测试去对。
 */
export const stubPolicy: LaunchPolicy = {
  isCredentialLikeName: (name) => /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD)$/.test(name),
  findSecretArg: (args) =>
    args.findIndex((arg, index) => /^--(?:api-key|token)=/.test(arg) || (/^--(?:api-key|token)$/.test(arg) && args[index + 1] !== undefined)),
  // security-allow(skip-permissions): 这是拦截名单的桩，用来拒绝跳过审批的参数，不是在预填
  findApprovalBypassArg: (args) => args.findIndex((arg) => /^(?:--dangerously-skip-permissions|--yolo)$/.test(arg)),
};

export interface TarEntryInput {
  name: string;
  data?: Uint8Array | string;
  type?: string;
  mode?: number;
  prefix?: string;
  linkname?: string;
}

/** 一个 ustar 条目：512 字节的头，加上按 512 对齐的内容。 */
export function tarEntry(entry: TarEntryInput): Buffer {
  const header = Buffer.alloc(512);
  const data =
    entry.data === undefined
      ? Buffer.alloc(0)
      : typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
  header.write(entry.name.slice(0, 100), 0, 100, 'latin1');
  if (entry.prefix !== undefined) header.write(entry.prefix.slice(0, 155), 345, 155, 'latin1');
  const octal = (value: number, offset: number, length: number): void => {
    header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'latin1');
  };
  octal(entry.mode ?? 0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(data.length, 124, 12);
  octal(0, 136, 12);
  header.write('        ', 148, 8, 'latin1');
  header.write(entry.type ?? '0', 156, 1, 'latin1');
  if (entry.linkname !== undefined) header.write(entry.linkname.slice(0, 100), 157, 100, 'latin1');
  header.write('ustar\0', 257, 6, 'latin1');
  header.write('00', 263, 2, 'latin1');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

/** 一个 tar 文件。默认带两块全零的结束标记。 */
export function tar(entries: TarEntryInput[], options: { end?: boolean } = {}): Buffer {
  return Buffer.concat([...entries.map(tarEntry), ...(options.end === false ? [] : [Buffer.alloc(1024)])]);
}

export const gzip = (data: Buffer): Buffer => gzipSync(data);

/** pax 扩展记录：一行一条“长度 键=值”。 */
export function pax(records: Record<string, string>): Buffer {
  const lines = Object.entries(records).map(([key, value]) => {
    const body = `${key}=${value}\n`;
    let length = body.length + 2;
    while (String(length).length + 1 + body.length !== length) length = String(length).length + 1 + body.length;
    return `${length} ${body}`;
  });
  return Buffer.from(lines.join(''), 'utf8');
}

/** GNU tar 把放不下的长文件名单独放在前一个条目里。 */
export const longNameEntry = (name: string): TarEntryInput => ({ name: '././@LongLink', type: 'L', data: Buffer.from(`${name}\0`, 'utf8') });

export const PUBLIC_ARCHIVE = 'https://downloads.example.com/tool-a-1.2.3.tar.gz';

export interface TargetJson {
  archive: string;
  cmd: string;
  sha256?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface PackageJson {
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AgentJson {
  id: string;
  name: string;
  version: string;
  description: string;
  authors?: string[];
  license?: string;
  license_url?: string;
  icon?: string;
  website?: string;
  repository?: string;
  distribution: { binary: Record<string, TargetJson>; npx?: PackageJson; uvx?: PackageJson };
}

/** 一条还没校验的目录条目，形状照注册表的格式。名字都是中性的，不借用任何真实产品。 */
export function agentJson(id = 'tool-a', patch: Partial<AgentJson> = {}): AgentJson {
  const target = (platform: string): TargetJson => ({
    archive: `https://downloads.example.com/${id}-${platform}.tar.gz`,
    cmd: `bin/${id}`,
    sha256: 'a'.repeat(64),
    args: ['--stdio'],
    env: { [`${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_MODE`]: 'acp' },
  });
  return {
    id,
    name: id,
    version: '1.2.3',
    description: '一个测试用的假条目',
    authors: ['Example Publisher'],
    license: 'MIT',
    website: 'https://example.invalid/tool',
    repository: 'https://example.invalid/tool/repo',
    distribution: {
      binary: { 'darwin-aarch64': target('darwin-aarch64'), 'linux-x86_64': target('linux-x86_64') },
      npx: { package: `@example/${id}-acp@1.2.3`, args: ['acp'], env: {} },
    },
    ...patch,
  };
}

export const indexJson = (agents: unknown[], version = '2026.01.01'): string => JSON.stringify({ version, agents });

/** 内存数据库，带与服务端 `Db.ensureSchema` 相同的行为（每个模块只建一次表）。 */
export function openDb(): SchemaDb & { close(): void } {
  const raw = new DatabaseSync(':memory:');
  const applied = new Map<string, number>();
  return {
    raw,
    ensureSchema(module, migrations) {
      const from = applied.get(module) ?? 0;
      for (const sql of migrations.slice(from)) raw.exec(sql);
      applied.set(module, migrations.length);
    },
    close: () => raw.close(),
  };
}

export type Route = (url: string, init: RequestInit) => Response;

/** 假的下载：按地址应答，并记下每一次请求。 */
export function fakeFetch(route: Route): { fetch: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return route(url, init);
    },
  };
}

export const streamOf = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

export const body = (data: Uint8Array | string, init: ResponseInit = {}): Response =>
  new Response(streamOf([typeof data === 'string' ? new TextEncoder().encode(data) : data]), { status: 200, ...init });

/** 把所有域名都解析到同一个公开地址。 */
export const publicLookup: LookupLike = async () => ['93.184.216.34'];
