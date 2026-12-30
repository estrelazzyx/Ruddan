/**
 * 附件存放（FR-WS-09）：上传的附件存放在项目目录之外，不得复制进工作区来绕过提供方的沙箱或审批规则。
 *
 * 存放位置只由附件根目录和随机 ID 决定，用户给的文件名只作为元数据保存，不参与拼路径。
 * 这里没有任何「把附件复制进工作区」的接口：智能体需要读附件时，由用户按读取范围单独授权
 * （见 confine.ts 的 createReadScope），不是把文件放进工作区。
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalPath, isInside, resolveInside } from './confine.ts';

export type AttachmentErrorCode =
  | 'E_ATTACHMENT_LOCATION'
  | 'E_BAD_ATTACHMENT_ID'
  | 'E_NOT_FOUND'
  | 'E_TOO_LARGE'
  | 'E_BUDGET_EXCEEDED';

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode;

  constructor(code: AttachmentErrorCode, message: string) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
  }
}

export interface AttachmentStoreOptions {
  /** 附件根目录，应当位于数据目录下。不存在会自动创建。 */
  root: string;
  /** 项目目录。附件不得存放在它里面，也不能把它包进来。 */
  projectDir: string;
  /** 单个附件的体积上限，默认 25 MiB。 */
  maxFileBytes?: number;
  /** 全部附件的体积上限，默认 512 MiB。 */
  maxTotalBytes?: number;
  /** 附件数量上限，默认 2000。 */
  maxFiles?: number;
}

export interface AttachmentMeta {
  /** 用户那边看到的文件名。只做展示，不参与拼路径。 */
  name: string;
  contentType?: string;
}

export interface StoredAttachment {
  id: string;
  bytes: number;
  name: string;
  contentType: string;
}

export interface AttachmentUsage {
  files: number;
  bytes: number;
}

const ID_PATTERN = /^[0-9a-f]{32}$/;
const SHARD_PATTERN = /^[0-9a-f]{2}$/;
const LIMITS = { maxFileBytes: 25 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024, maxFiles: 2000 };
const TYPE_FALLBACK = 'application/octet-stream';

function cleanName(name: string): string {
  const last = basename(String(name ?? '').replace(/\\/g, '/'));
  const cleaned = last.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : 'attachment';
}

/**
 * 一个环境的附件存储。数据目录归服务端独占（DP-1），所以预算只在内存里计数，启动时从磁盘重建。
 */
export class AttachmentStore {
  private readonly root: string;
  private readonly limits: Required<Pick<AttachmentStoreOptions, 'maxFileBytes' | 'maxTotalBytes' | 'maxFiles'>>;
  private counted: AttachmentUsage;

  constructor(options: AttachmentStoreOptions) {
    const wanted = resolve(options.root);
    const project = canonicalPath(resolve(options.projectDir));
    // 根目录可能还不存在：已存在的部分取真实路径，再接上最后一段。
    const root = existsSync(wanted) ? canonicalPath(wanted) : join(canonicalPath(dirname(wanted)), basename(wanted));
    if (isInside(project, root) || isInside(root, project)) {
      throw new AttachmentError('E_ATTACHMENT_LOCATION', '附件目录与项目目录不能互相包含：附件必须存放在项目目录之外');
    }
    this.root = root;
    this.limits = {
      maxFileBytes: options.maxFileBytes ?? LIMITS.maxFileBytes,
      maxTotalBytes: options.maxTotalBytes ?? LIMITS.maxTotalBytes,
      maxFiles: options.maxFiles ?? LIMITS.maxFiles,
    };
    mkdirSync(root, { recursive: true });
    this.counted = AttachmentStore.scan(root);
  }

  private static scan(root: string): AttachmentUsage {
    const usage: AttachmentUsage = { files: 0, bytes: 0 };
    for (const shard of readdirSync(root)) {
      if (!SHARD_PATTERN.test(shard)) continue;
      const dir = join(root, shard);
      if (!statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (!ID_PATTERN.test(name)) continue;
        const stats = statSync(join(dir, name));
        if (!stats.isFile()) continue;
        usage.files += 1;
        usage.bytes += stats.size;
      }
    }
    return usage;
  }

  private blobPath(id: string): string {
    if (!ID_PATTERN.test(id)) {
      throw new AttachmentError('E_BAD_ATTACHMENT_ID', '附件标识的格式不对');
    }
    // 纵深防御：标识已经通过格式校验，路径仍然再过一遍限定。
    return resolveInside(this.root, `${id.slice(0, 2)}/${id}`);
  }

  /** 先写临时文件再改名，中途崩溃不会留下半个附件被当成完整的。 */
  private writeAtomically(path: string, bytes: Uint8Array): void {
    const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    const fd = openSync(temp, 'wx', 0o600);
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(temp);
      } catch {
        // 临时文件已经不在了。
      }
      throw error;
    }
    closeSync(fd);
    renameSync(temp, path);
  }

  put(data: Uint8Array, meta: AttachmentMeta): StoredAttachment {
    if (data.byteLength > this.limits.maxFileBytes) {
      throw new AttachmentError('E_TOO_LARGE', `附件超过单个文件的体积上限（${this.limits.maxFileBytes} 字节）`);
    }
    if (
      this.counted.files + 1 > this.limits.maxFiles ||
      this.counted.bytes + data.byteLength > this.limits.maxTotalBytes
    ) {
      throw new AttachmentError('E_BUDGET_EXCEEDED', '附件的总体预算已用完，请清理旧附件');
    }
    const id = randomBytes(16).toString('hex');
    const blob = this.blobPath(id);
    mkdirSync(dirname(blob), { recursive: true });
    this.writeAtomically(blob, data);
    const stored: StoredAttachment = {
      id,
      bytes: data.byteLength,
      name: cleanName(meta.name),
      contentType: meta.contentType ?? TYPE_FALLBACK,
    };
    try {
      this.writeAtomically(`${blob}.json`, new TextEncoder().encode(JSON.stringify(stored)));
    } catch (error) {
      unlinkSync(blob);
      throw error;
    }
    this.counted = { files: this.counted.files + 1, bytes: this.counted.bytes + data.byteLength };
    return stored;
  }

  /** 附件的元数据；不存在返回 null。 */
  get(id: string): StoredAttachment | null {
    const blob = this.blobPath(id);
    if (!existsSync(blob)) return null;
    const sidecar = `${blob}.json`;
    const parsed: Partial<StoredAttachment> = existsSync(sidecar)
      ? (JSON.parse(readFileSync(sidecar, 'utf8')) as Partial<StoredAttachment>)
      : {};
    return {
      id,
      bytes: statSync(blob).size,
      name: typeof parsed.name === 'string' ? parsed.name : 'attachment',
      contentType: typeof parsed.contentType === 'string' ? parsed.contentType : TYPE_FALLBACK,
    };
  }

  read(id: string): Uint8Array {
    const blob = this.blobPath(id);
    if (!existsSync(blob)) throw new AttachmentError('E_NOT_FOUND', '附件不存在');
    return new Uint8Array(readFileSync(blob));
  }

  /**
   * 附件在磁盘上的位置，给服务端自己读文件或签发资源地址（FR-SEC-05）用。
   * 不要把它写进事件或交给智能体。
   */
  pathFor(id: string): string {
    return this.blobPath(id);
  }

  delete(id: string): boolean {
    const blob = this.blobPath(id);
    if (!existsSync(blob)) return false;
    const bytes = statSync(blob).size;
    unlinkSync(blob);
    try {
      unlinkSync(`${blob}.json`);
    } catch {
      // 元数据文件可能本来就没有。
    }
    this.counted = { files: this.counted.files - 1, bytes: this.counted.bytes - bytes };
    return true;
  }

  list(): StoredAttachment[] {
    const out: StoredAttachment[] = [];
    for (const shard of readdirSync(this.root)) {
      if (!SHARD_PATTERN.test(shard)) continue;
      for (const name of readdirSync(join(this.root, shard))) {
        if (ID_PATTERN.test(name)) {
          const item = this.get(name);
          if (item) out.push(item);
        }
      }
    }
    return out;
  }

  usage(): AttachmentUsage {
    return { ...this.counted };
  }
}
