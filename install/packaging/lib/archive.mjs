// 发行包的打包核心：挑文件、写清单、打出一个可复现的 tar.gz。
//
// 不用系统自带的 tar：BSD tar 与 GNU tar 的参数不一样，没法保证两边打出来的包逐字节相同。
// 这里自己按 ustar / pax 格式写 tar，再自己拼 gzip 的头尾（不带时间戳），同样的源码总是得到同样的包。
// 包里不收链接——安装器解压时会拒绝带链接的包，所以打包这一头就不放进去。
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

const BLOCK = 512;
/** 固定的修改时间：2026-01-01T00:00:00Z。与 SOURCE_DATE_EPOCH 的约定一样，打包时间不进包。 */
export const FIXED_MTIME = 1767225600;
export const RELEASE_MANIFEST = 'RELEASE.json';

/** 不进发行包的路径（相对程序根目录）。 */
const EXCLUDED = [
  /^(?:dist|\.cache|\.marina|\.ruddan)(\/|$)/,
  /^COORDINATION\.md$/,
  /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm))?$/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.npmrc$/,
  /^\.data(\/|$)/,
  /^(apps|packages)\/[^/]+\/dist(\/|$)/,
  // 先构建桌面端再打源码包时，不能带入嵌套的单文件程序、应用包或 Rust 依赖。
  /^apps\/desktop\/(?:resources|src-tauri\/(?:target|gen))(\/|$)/,
  /^apps\/desktop-macos\/build(\/|$)/,
  /(^|\/)coverage(\/|$)/,
  /(^|\/)\.DS_Store$/,
  // 任何 .env*：发行包里绝不能带配置里的机密。
  /(^|\/)\.env(\.[^/]+)?$/,
  /\.(log|pem|p12|pfx|key)$/,
];

/** 排除规则的例外：给人抄的样例，里面没有真东西。 */
const EXCLUDED_EXCEPTIONS = new Set(['.env.example', '.env.sample', '.env.template']);

export function isExcluded(path) {
  if (EXCLUDED_EXCEPTIONS.has(path.slice(path.lastIndexOf('/') + 1))) return false;
  return EXCLUDED.some((pattern) => pattern.test(path));
}

/**
 * 列出要打进包里的文件与目录，按路径排序。
 * 遇到链接就报错：包里不收链接，免得安装器那边还要猜它指向哪里。
 */
export function collectFiles(source) {
  const entries = [];
  const excluded = [];
  const links = [];
  const walk = (rel) => {
    const items = readdirSync(rel ? join(source, rel) : source, { withFileTypes: true });
    items.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const item of items) {
      const path = rel ? `${rel}/${item.name}` : item.name;
      if (isExcluded(path)) {
        if (!item.isDirectory()) excluded.push(path);
        continue;
      }
      if (item.isSymbolicLink()) {
        links.push(path);
        continue;
      }
      if (item.isDirectory()) {
        entries.push({ path: `${path}/`, directory: true, abs: join(source, path) });
        walk(path);
      } else if (item.isFile()) {
        entries.push({ path, directory: false, abs: join(source, path) });
      }
    }
  };
  walk('');
  if (links.length > 0) {
    throw new Error(
      `源码里有链接，发行包不收链接。请把它们移出源码目录或加进排除规则：${links.slice(0, 5).join('、')}${links.length > 5 ? `（共 ${links.length} 个）` : ''}`,
    );
  }
  return { entries, excluded };
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

/** ustar 文件头。名字放不下时返回 null，调用方先写一个 pax 头。 */
function ustarHeader(name, mode, size, typeflag) {
  const buffer = Buffer.alloc(BLOCK);
  let short = name;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    // 前缀最多 155 字节、最后一段最多 100 字节，在斜杠处切开。
    let split = -1;
    for (let index = name.length - 1; index > 0; index -= 1) {
      if (name[index] !== '/') continue;
      if (Buffer.byteLength(name.slice(index + 1), 'utf8') <= 100 && Buffer.byteLength(name.slice(0, index), 'utf8') <= 155) {
        split = index;
        break;
      }
    }
    if (split === -1) return null;
    prefix = name.slice(0, split);
    short = name.slice(split + 1);
  }
  buffer.write(short, 0, 100, 'utf8');
  buffer.write(octal(mode, 8), 100);
  buffer.write(octal(0, 8), 108);
  buffer.write(octal(0, 8), 116);
  buffer.write(octal(size, 12), 124);
  buffer.write(octal(FIXED_MTIME, 12), 136);
  buffer.write('        ', 148);
  buffer.write(typeflag, 156);
  buffer.write('ustar\0', 257);
  buffer.write('00', 263);
  buffer.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of buffer) sum += byte;
  buffer.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return buffer;
}

/** pax 扩展头：把放不下的完整路径记在 path 记录里。所有 tar 实现都认。 */
function paxHeader(name) {
  const record = `path=${name}\n`;
  // 记录的长度包含它自己、一个空格和记录内容；长度多一位，总数也多一位，所以算到稳定为止。
  let length = record.length + 3;
  while (String(length).length + 1 + record.length !== length) length = String(length).length + 1 + record.length;
  const body = `${length} ${record}`;
  const content = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / BLOCK) * BLOCK);
  content.write(body, 0, 'utf8');
  return Buffer.concat([ustarHeader('PaxHeader', 0o644, Buffer.byteLength(body), 'x'), content]);
}

function padded(content) {
  const remainder = content.length % BLOCK;
  return remainder === 0 ? content : Buffer.concat([content, Buffer.alloc(BLOCK - remainder)]);
}

/** 一个条目的头。名字放不下时，前面加一个 pax 头，头里用一个占位名。 */
function headerFor(path, mode, size, typeflag) {
  const header = ustarHeader(path, mode, size, typeflag);
  if (header) return [header];
  return [paxHeader(path), ustarHeader(typeflag === '5' ? 'PaxEntry/' : 'PaxEntry', mode, size, typeflag)];
}

/**
 * 把一批文件写成一个 tar（未压缩）。目录与普通文件两种；属主、时间都是固定的。
 * 返回 { tar, files }，files 是清单：路径、SHA256、字节数、权限。
 */
export function buildTar(entries) {
  const parts = [];
  const files = [];
  for (const entry of entries) {
    const mode = entry.directory || (lstatSync(entry.abs).mode & 0o111) ? 0o755 : 0o644;
    if (entry.directory) {
      parts.push(...headerFor(entry.path, mode, 0, '5'));
      continue;
    }
    const content = readFileSync(entry.abs);
    files.push({ path: entry.path, sha256: sha256(content), size: content.length, mode: mode.toString(8).slice(-3) });
    parts.push(...headerFor(entry.path, mode, content.length, '0'), padded(content));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return { tar: Buffer.concat(parts), files };
}

/** gzip，但不写时间与原始文件名，压缩级别固定。 */
export function gzipDeterministic(data) {
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data), 0);
  trailer.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([header, deflateRawSync(data, { level: 9 }), trailer]);
}

/** 清单文件的内容：版本、生成时间、每个文件的路径、哈希、大小、权限。 */
export function renderManifest(manifest, files) {
  return `${JSON.stringify({ format: 1, ...manifest, files }, null, 2)}\n`;
}

/**
 * 打一个发行包：源码目录 + 写进包里根目录的清单（RELEASE.json，不含它自己的哈希）。
 * 返回 { tarball, files, excluded }。
 */
export function buildRelease(source, manifest) {
  const { entries, excluded } = collectFiles(source);
  const { tar, files } = buildTar(entries);
  const manifestBytes = Buffer.from(renderManifest(manifest, files), 'utf8');
  const withManifest = Buffer.concat([tar.subarray(0, tar.length - BLOCK * 2), ...headerFor(RELEASE_MANIFEST, 0o644, manifestBytes.length, '0'), padded(manifestBytes), Buffer.alloc(BLOCK * 2)]);
  return { tarball: gzipDeterministic(withManifest), files, excluded };
}
