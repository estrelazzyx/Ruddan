import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { closeSync, openSync, rmSync, writeSync } from 'node:fs';
import { isIP } from 'node:net';
import { RegistryError } from './errors.ts';

/**
 * 下载第三方内容的三条线：只连 HTTPS；不跟随跳转（内容不能被换到别处）；有大小与时间上限。
 * 地址来自注册表，是第三方数据，所以还要防它把服务端引去访问本机或内网。
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type LookupLike = (host: string) => Promise<string[]>;

export interface DownloadLimits {
  maxBytes: number;
  timeoutMs: number;
}

export const DEFAULT_DOWNLOAD_LIMITS: DownloadLimits = { maxBytes: 256 * 1024 * 1024, timeoutMs: 120_000 };

export interface DownloadDeps {
  fetch: FetchLike;
  lookup: LookupLike;
  limits: DownloadLimits;
}

export interface Downloaded {
  bytes: number;
  sha256: string;
}

/** 系统的域名解析。测试里换成假的，不联网。 */
export const systemLookup: LookupLike = (host) =>
  dnsLookup(host, { all: true }).then((rows) => rows.map((row) => row.address));

/** 回环、内网、链路本地、组播与保留地址。看不懂的地址也算在里面。 */
export function isPrivateAddress(address: string): boolean {
  const plain = address.toLowerCase().replace(/%.*$/, '');
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(plain);
  if (dotted?.[1] !== undefined) {
    const [first = 0, second = 0] = dotted[1].split('.').map(Number);
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      first >= 224
    );
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(plain);
  if (mapped !== null) {
    const high = parseInt(mapped[1] ?? '0', 16);
    const low = parseInt(mapped[2] ?? '0', 16);
    return isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  if (plain === '::' || plain === '::1') return true;
  const first = parseInt(plain.split(':')[0] ?? '', 16);
  if (Number.isNaN(first)) return true;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/** 下载地址必须是不带账号密码的 HTTPS 网址，并且不指向本机或内网。域名在下载前解析一次来核对。 */
export async function assertSafeUrl(raw: string, lookup: LookupLike): Promise<void> {
  const unsafe = (detail: string): RegistryError => new RegistryError('unsafe_url', `下载地址不可以用：${detail}`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw unsafe('不是合法的网址');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw unsafe('必须是不带账号密码的 HTTPS 网址');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (host === '' || host === 'localhost' || ['.localhost', '.local', '.internal', '.arpa'].some((suffix) => host.endsWith(suffix))) {
    throw unsafe(`不能指向“${host}”`);
  }
  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) throw unsafe(`不能指向本机或内网地址 ${host}`);
    return;
  }
  if (!host.includes('.')) throw unsafe(`“${host}”不是公开域名`);
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new RegistryError('network_error', `域名“${host}”解析不了`);
  }
  if (addresses.length === 0) throw new RegistryError('network_error', `域名“${host}”没有解析结果`);
  const privateAddress = addresses.find(isPrivateAddress);
  if (privateAddress !== undefined) throw unsafe(`“${host}”解析到了本机或内网地址 ${privateAddress}`);
}

function failure(error: unknown, what: string, aborted: boolean): RegistryError {
  if (error instanceof RegistryError) return error;
  if (aborted) return new RegistryError('timeout', `${what}：超时`);
  const detail = error instanceof Error ? error.message : String(error);
  return new RegistryError('network_error', `${what}：${detail.slice(0, 200)}`);
}

const discard = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => {});
};

/** 取回一个地址的内容，分块交给 consume。超过上限或超时就停，已知的失败都换成带原因的错误。 */
async function withBody(url: string, deps: DownloadDeps, consume: (chunk: Buffer) => void): Promise<{ bytes: number }> {
  await assertSafeUrl(url, deps.lookup);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.limits.timeoutMs);
  let over = false;
  try {
    let response: Response;
    try {
      response = await deps.fetch(url, { redirect: 'manual', signal: controller.signal });
    } catch (error) {
      throw failure(error, '连接不上下载地址', controller.signal.aborted);
    }
    if (response.status >= 300 && response.status < 400) {
      await discard(response);
      throw new RegistryError('redirect_refused', '下载地址要求跳转。不跟随跳转，免得内容被换到别处');
    }
    if (!response.ok) {
      await discard(response);
      throw new RegistryError('http_error', `下载失败：HTTP ${response.status}`);
    }
    if (response.body === null) throw new RegistryError('http_error', '下载响应没有内容');

    let bytes = 0;
    try {
      for await (const part of response.body) {
        const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part.buffer, part.byteOffset, part.byteLength);
        bytes += chunk.length;
        if (bytes > deps.limits.maxBytes) {
          over = true;
          controller.abort();
          break;
        }
        // 写文件这类调用方的出错不归到“下载出错”里。
        try {
          consume(chunk);
        } catch (error) {
          if (error instanceof RegistryError) throw error;
          throw new RegistryError('io_error', `写不下下载的内容：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
        }
      }
    } catch (error) {
      // 超过上限是我们自己中止的，不算下载出错。
      if (!over) throw failure(error, '下载中断', controller.signal.aborted);
    }
    if (over) throw new RegistryError('too_large', `内容超过 ${deps.limits.maxBytes} 字节，已停止`);
    return { bytes };
  } finally {
    clearTimeout(timer);
  }
}

/** 下载到一个还不存在的文件，边下边算 SHA-256。失败时不留下半截文件。 */
export async function downloadToFile(url: string, target: string, deps: DownloadDeps): Promise<Downloaded> {
  const hash = createHash('sha256');
  let created = false;
  let fd: number | undefined;
  try {
    const { bytes } = await withBody(url, deps, (chunk) => {
      if (fd === undefined) {
        // 用 x 方式打开：目标已经存在就失败，绝不覆盖别人的文件。
        fd = openSync(target, 'wx');
        created = true;
      }
      hash.update(chunk);
      writeSync(fd, chunk);
    }).finally(() => {
      if (fd !== undefined) closeSync(fd);
    });
    return { bytes, sha256: hash.digest('hex') };
  } catch (error) {
    // 只清理自己建的那半截文件。
    if (created) rmSync(target, { force: true });
    throw error;
  }
}

/** 取回一小段文本（目录本身）。 */
export async function fetchText(url: string, deps: DownloadDeps): Promise<{ text: string; bytes: number }> {
  const chunks: Buffer[] = [];
  const { bytes } = await withBody(url, deps, (chunk) => {
    chunks.push(chunk);
  });
  return { text: Buffer.concat(chunks).toString('utf8'), bytes };
}
