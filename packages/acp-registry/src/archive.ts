import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, openSync, readSync, chmodSync, closeSync, writeSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { RegistryError } from './errors.ts';

/**
 * 把一个已经核对过 SHA-256 的压缩包解到空目录里。
 * 只认 tar 与 tar.gz；只解出普通文件与目录。链接、设备文件、绝对路径、往上走的路径、重复的路径、
 * 带特权的权限位一律整包拒绝。校验和证明“拿到的就是注册表公布的那个”，这里保证“它落盘时越不出这个目录”。
 */

const BLOCK = 512;

export interface ExtractLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const DEFAULT_EXTRACT_LIMITS: ExtractLimits = {
  maxEntries: 4096,
  maxFileBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
};

export interface ExtractedFile {
  /** 相对解压根目录的路径。 */
  path: string;
  sha256: string;
  size: number;
  executable: boolean;
}

export interface ExtractResult {
  files: ExtractedFile[];
  totalBytes: number;
}

const unsafe = (detail: string): RegistryError => new RegistryError('unsafe_entry', `压缩包不安全：${detail}`);
const corrupt = (detail: string): RegistryError => new RegistryError('corrupt_archive', `压缩包已损坏：${detail}`);

/** 错误信息里引用条目名时截短，免得一个超长名字撑爆日志。 */
const show = (name: string): string => (name.length > 120 ? `${name.slice(0, 120)}…` : name);

/** 按块读取一个字节流：每次要“最多 n 个字节”，流结束了就给短的。 */
class ByteReader {
  private readonly chunks: Buffer[] = [];
  private available = 0;
  private readonly iterator: AsyncIterator<unknown>;

  constructor(source: AsyncIterable<unknown>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async read(count: number): Promise<Buffer> {
    while (this.available < count) {
      let next: IteratorResult<unknown>;
      try {
        next = await this.iterator.next();
      } catch {
        throw corrupt('解不开，数据不完整或不是声明的格式');
      }
      if (next.done) break;
      const value = next.value;
      const chunk = value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(String(value), 'utf8');
      if (chunk.length === 0) continue;
      this.chunks.push(chunk);
      this.available += chunk.length;
    }
    const take = Math.min(count, this.available);
    const out = Buffer.alloc(take);
    let offset = 0;
    while (offset < take) {
      const head = this.chunks[0];
      if (head === undefined) break;
      const length = Math.min(head.length, take - offset);
      head.copy(out, offset, 0, length);
      offset += length;
      this.available -= length;
      if (length === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(length);
    }
    return out;
  }
}

interface Source {
  iterable: AsyncIterable<unknown>;
  close: () => Promise<void>;
}

function openSource(archivePath: string): Source {
  const probe = Buffer.alloc(264);
  const fd = openSync(archivePath, 'r');
  let length = 0;
  try {
    length = readSync(fd, probe, 0, probe.length, 0);
  } finally {
    closeSync(fd);
  }
  if (length >= 2 && probe[0] === 0x1f && probe[1] === 0x8b) {
    const gunzip = createGunzip();
    // pipeline 只用来把读文件的出错接到解压这一侧；出错会在读的时候看到，这里不重复报。
    const settled = new Promise<void>((resolve) => {
      pipeline(createReadStream(archivePath), gunzip, () => resolve());
    });
    return {
      iterable: gunzip,
      close: async () => {
        gunzip.destroy();
        await settled;
      },
    };
  }
  if (length >= 262 && probe.subarray(257, 262).toString('latin1') === 'ustar') {
    const stream = createReadStream(archivePath);
    return {
      iterable: stream,
      close: async () => {
        stream.destroy();
      },
    };
  }
  if (length >= 4 && probe[0] === 0x50 && probe[1] === 0x4b) {
    throw new RegistryError('unsupported_archive', '不支持 zip 压缩包，只支持 tar 与 tar.gz');
  }
  throw new RegistryError('unsupported_archive', '不是 tar 或 tar.gz 压缩包');
}

const isZeroBlock = (block: Buffer): boolean => block.every((byte) => byte === 0);

/** 头部里的数字：八进制，或者很大的数用的基数 256 写法。 */
function parseNumber(header: Buffer, offset: number, length: number): number {
  const field = header.subarray(offset, offset + length);
  if (((field[0] ?? 0) & 0x80) !== 0) {
    let value = (field[0] ?? 0) & 0x7f;
    for (let index = 1; index < field.length; index += 1) value = value * 256 + (field[index] ?? 0);
    return value;
  }
  const raw = field.toString('latin1').replace(/\0[\s\S]*$/, '').trim();
  if (raw === '') return 0;
  if (!/^[0-7]+$/.test(raw)) throw corrupt('头部里的数字读不懂');
  return parseInt(raw, 8);
}

function verifyChecksum(header: Buffer): void {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0);
  if (sum !== parseNumber(header, 148, 8)) throw corrupt('头部的校验和对不上');
}

function cString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function headerName(header: Buffer): string | null {
  const name = cString(header.subarray(0, 100));
  const magic = header.subarray(257, 263).toString('latin1');
  if (magic === 'ustar\0' || magic === 'ustar ') {
    const prefix = cString(header.subarray(345, 500));
    if (prefix !== '') return `${prefix}/${name}`;
  }
  return name === '' ? null : name;
}

/** pax 扩展头：一行一条“长度 键=值”。 */
function paxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(data.subarray(offset, space).toString('latin1'));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) throw corrupt('扩展记录读不懂');
    const record = data.subarray(space + 1, offset + length).toString('utf8').replace(/\n$/, '');
    const equals = record.indexOf('=');
    if (equals !== -1) records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

function safeSegments(raw: string): string[] {
  if (raw.length > 1024 || raw.includes('\0') || raw.includes('\\')) throw unsafe(`条目名不合法：${show(raw)}`);
  if (raw.startsWith('/')) throw unsafe(`条目是绝对路径：${show(raw)}`);
  const segments = raw.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) throw unsafe(`条目没有路径：${show(raw)}`);
  for (const segment of segments) {
    if (segment === '..') throw unsafe(`条目往上走：${show(raw)}`);
    if (Buffer.byteLength(segment) > 255) throw unsafe(`条目名太长：${show(raw)}`);
    if (/^[A-Za-z]:/.test(segment)) throw unsafe(`条目名里有盘符：${show(raw)}`);
    if (
      process.platform === 'win32' &&
      (/[<>:"|?*\u0000-\u001f]/.test(segment) ||
        /[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))
    ) {
      throw unsafe(`条目名在 Windows 上不安全：${show(raw)}`);
    }
  }
  return segments;
}

function ensureDir(path: string): void {
  let stat: Stats | null = null;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (stat !== null) {
    if (!stat.isDirectory()) throw unsafe(`有个文件占了目录的位置：${show(path)}`);
    return;
  }
  try {
    mkdirSync(path, { recursive: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') throw unsafe(`建不了目录：${show(path)}`);
    throw error;
  }
}

async function skip(reader: ByteReader, count: number): Promise<void> {
  const skipped = await reader.read(count);
  if (skipped.length < count) throw corrupt('在条目中间就结束了');
}

async function writeEntry(reader: ByteReader, target: string, path: string, size: number, executable: boolean): Promise<ExtractedFile> {
  ensureDir(dirname(target));
  let fd: number;
  try {
    // 用 x 方式打开：同一个路径出现第二次就直接失败。
    fd = openSync(target, 'wx');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') throw unsafe(`同一个路径出现了两次，或者目录位置被文件占了：${show(path)}`);
    throw error;
  }
  const hash = createHash('sha256');
  try {
    let remaining = size;
    while (remaining > 0) {
      const chunk = await reader.read(Math.min(64 * 1024, remaining));
      if (chunk.length === 0) throw corrupt(`文件“${show(path)}”只写了一半就结束了`);
      hash.update(chunk);
      writeSync(fd, chunk);
      remaining -= chunk.length;
    }
  } finally {
    closeSync(fd);
  }
  // 不保留压缩包里的权限细节：可执行就是 755，否则 644。setuid 这一类位一律丢掉。
  chmodSync(target, executable ? 0o755 : 0o644);
  await skip(reader, (BLOCK - (size % BLOCK)) % BLOCK);
  return { path, sha256: hash.digest('hex'), size, executable };
}

export async function extractArchive(archivePath: string, destDir: string, limits: ExtractLimits = DEFAULT_EXTRACT_LIMITS): Promise<ExtractResult> {
  const source = openSource(archivePath);
  const reader = new ByteReader(source.iterable);
  const files: ExtractedFile[] = [];
  let totalBytes = 0;
  let entries = 0;
  /** GNU tar 把放不下的长文件名放在前一个条目里。 */
  let longName: string | null = null;
  let paxPath: string | null = null;
  let paxSize: number | null = null;
  try {
    for (;;) {
      const header = await reader.read(BLOCK);
      // 没有结束标记也算完：整包的 SHA-256 已经对过了，内容就是公布的那个。
      if (header.length < BLOCK || isZeroBlock(header)) break;
      verifyChecksum(header);
      const type = String.fromCharCode(header[156] ?? 0);
      const size = paxSize ?? parseNumber(header, 124, 12);

      if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
        entries += 1;
        if (entries > limits.maxEntries * 4) throw new RegistryError('too_large', `压缩包里的条目超过 ${limits.maxEntries * 4} 个`);
        const data = await reader.read(size);
        if (data.length < size) throw corrupt('在条目中间就结束了');
        await skip(reader, (BLOCK - (size % BLOCK)) % BLOCK);
        if (type === 'L') longName = cString(data);
        if (type === 'x') {
          const records = paxRecords(data);
          if (records.path !== undefined) paxPath = records.path;
          if (records.size !== undefined) {
            if (!/^\d{1,16}$/.test(records.size)) throw corrupt('扩展记录里的大小读不懂');
            paxSize = Number(records.size);
          }
        }
        continue;
      }

      // 攒着的名字与大小只对紧跟着的这一条有效。
      const pendingName = paxPath ?? longName ?? headerName(header);
      longName = null;
      paxPath = null;
      paxSize = null;
      entries += 1;
      if (entries > limits.maxEntries) throw new RegistryError('too_large', `压缩包里的条目超过 ${limits.maxEntries} 个`);
      if (pendingName === null) throw corrupt('有一个条目没有名字');

      const segments = safeSegments(pendingName);
      const target = join(destDir, ...segments);
      if (type === '5') {
        ensureDir(target);
        continue;
      }
      // 0 是普通文件，7 是 GNU 的“连续文件”，也当普通文件；其余（链接、设备、管道、不认识的）都不要。
      if (type !== '0' && type !== '\0' && type !== '7') {
        throw unsafe(`有不认识的条目（类型 ${JSON.stringify(type)}）：${show(pendingName)}`);
      }
      if (!Number.isSafeInteger(size) || size < 0) throw corrupt('文件大小读不懂');
      if (size > limits.maxFileBytes) throw new RegistryError('too_large', `文件“${show(pendingName)}”超过 ${limits.maxFileBytes} 字节`);
      if (totalBytes + size > limits.maxTotalBytes) throw new RegistryError('too_large', `解出来的内容超过 ${limits.maxTotalBytes} 字节`);

      const executable = (parseNumber(header, 100, 8) & 0o111) !== 0;
      files.push(await writeEntry(reader, target, segments.join('/'), size, executable));
      totalBytes += size;
    }
    if (files.length === 0) throw corrupt('里面一个文件都没有');
    return { files, totalBytes };
  } finally {
    await source.close();
  }
}
