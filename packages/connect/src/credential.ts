/**
 * 凭据库：一个环境一条，放长效令牌与设备私钥。
 *
 * **这是整个客户端最敏感的一份东西。** 拿到它的人可以用这台设备的身份连到那个环境。
 * 需求要它只存在操作系统的凭据库里（FR-SEC-03）。本包给的是两样：
 * - 内存实现：给测试、给调用方自己接系统凭据库时对照。
 * - 文件实现：**退而求其次**，明文落盘，权限收紧到只有本人可读。原因如实写在这里：
 *   macOS 的钥匙串命令行要把口令放在参数里（同机其他用户用 ps 看得到），Windows 的凭据库与 Linux 的
 *   secret-service 都要原生模块，而本仓库不引入需要编译的依赖。桌面壳有自己的原生桥，应当在那边接系统凭据库，
 *   再用这里的 CredentialStore 接口交进来。
 *
 * 不管哪种实现，凭据都按环境存、不按路由存：一次配对，所有路由都能用（FR-RMT-18）。
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { MinTransport } from '@marina/contracts';
import { ConnectError, type CredentialStore, type PendingPairing, type RemoteCredential } from './types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** 一条凭据读回来之后还合不合法。 */
export function asCredential(value: unknown): RemoteCredential | null {
  if (!isRecord(value)) return null;
  const { environmentId, token, publicKey, privateKey, sessionId, deviceId, deviceName, createdAt } = value;
  const minTransport = value['minTransport'];
  if (
    !nonEmpty(environmentId) ||
    !nonEmpty(token) ||
    !nonEmpty(publicKey) ||
    !nonEmpty(privateKey) ||
    !nonEmpty(sessionId) ||
    !nonEmpty(deviceId) ||
    typeof deviceName !== 'string' ||
    (minTransport !== 'loopback' && minTransport !== 'tls')
  ) {
    return null;
  }
  return {
    environmentId,
    token,
    publicKey,
    privateKey,
    sessionId,
    minTransport: minTransport as MinTransport,
    deviceId,
    deviceName,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0,
  };
}

export function asPending(value: unknown): PendingPairing | null {
  if (!isRecord(value)) return null;
  const { environmentId, pendingToken, publicKey, privateKey } = value;
  if (!nonEmpty(environmentId) || !nonEmpty(pendingToken) || !nonEmpty(publicKey) || !nonEmpty(privateKey)) return null;
  return {
    environmentId,
    pendingToken,
    publicKey,
    privateKey,
    deviceName: typeof value['deviceName'] === 'string' ? value['deviceName'] : '',
    createdAt: typeof value['createdAt'] === 'number' && Number.isFinite(value['createdAt']) ? value['createdAt'] : 0,
  };
}

export function createMemoryCredentialStore(): CredentialStore {
  const credentials = new Map<string, RemoteCredential>();
  const pending = new Map<string, PendingPairing>();
  return {
    get: (environmentId) => credentials.get(environmentId) ?? null,
    put(credential) {
      // 重新配对成功：之前那张认领凭据作废。
      pending.delete(credential.environmentId);
      credentials.set(credential.environmentId, { ...credential });
    },
    delete(environmentId) {
      pending.delete(environmentId);
      return credentials.delete(environmentId);
    },
    list: () => [...credentials.keys()],
    savePending(value) {
      pending.set(value.environmentId, { ...value });
    },
    loadPending: (environmentId) => pending.get(environmentId) ?? null,
    clearPending: (environmentId) => {
      pending.delete(environmentId);
    },
  };
}

interface FileShape {
  format: 'marina-credentials';
  version: 1;
  credentials: RemoteCredential[];
  pending: PendingPairing[];
}

export interface FileCredentialStoreOptions {
  /** 文件权限。默认只有本人可读写。 */
  mode?: number;
}

/**
 * 明文落盘的凭据库。写的时候先写同目录下的临时文件（权限在创建时就收紧），再原子地换上去，
 * 所以不会出现写了一半、所有环境都读不出来的情况。读的时候发现文件权限过宽会顺手收紧。
 */
export function createFileCredentialStore(path: string, options: FileCredentialStoreOptions = {}): CredentialStore {
  const mode = options.mode ?? 0o600;
  let cache: FileShape | null = null;

  const storageError = (detail: string): ConnectError => new ConnectError('storage', `凭据库（${path}）${detail}`, true);

  const empty = (): FileShape => ({ format: 'marina-credentials', version: 1, credentials: [], pending: [] });

  function load(): FileShape {
    if (cache !== null) return cache;
    if (!existsSync(path)) {
      cache = empty();
      return cache;
    }
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      throw storageError(`读不出来：${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw storageError('不是合法的 JSON。它不会被覆盖：请把它移开，再重新配对');
    }
    if (!isRecord(parsed) || parsed['format'] !== 'marina-credentials') {
      throw storageError('的格式不认识。它不会被覆盖：请把它移开，再重新配对');
    }
    if (parsed['version'] !== 1) {
      throw storageError(`是第 ${String(parsed['version'])} 版，这里只认第 1 版。请升级客户端，或者把它移开再重新配对`);
    }
    if (!Array.isArray(parsed['credentials']) || !Array.isArray(parsed['pending'])) {
      throw storageError('里缺了必要的列表。它不会被覆盖：请把它移开，再重新配对');
    }
    const credentials = parsed['credentials'].map(asCredential);
    const pending = parsed['pending'].map(asPending);
    if (credentials.includes(null) || pending.includes(null)) {
      throw storageError('里有内容残缺的条目。它不会被覆盖：请把它移开，再重新配对');
    }
    cache = { format: 'marina-credentials', version: 1, credentials: credentials as RemoteCredential[], pending: pending as PendingPairing[] };
    tighten();
    return cache;
  }

  /** 权限过宽就收紧。Windows 上 chmod 的作用有限，失败也不当作错误。 */
  function tighten(): void {
    try {
      if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, mode);
    } catch {
      // 平台不支持时忽略。
    }
  }

  function save(): void {
    const shape = load();
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const text = JSON.stringify(shape, null, 2);
    const fd = openSync(temporary, 'w', mode);
    try {
      writeFileSync(fd, text, 'utf8');
      // 落到磁盘上再换名：掉电之后不会留下一个写了一半的文件。
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try {
        unlinkSync(temporary);
      } catch {
        // 临时文件已经不在了。
      }
      throw storageError(`写不进去：${error instanceof Error ? error.message : String(error)}`);
    }
    closeSync(fd);
    try {
      renameSync(temporary, path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // 临时文件已经不在了。
      }
      throw storageError(`写不进去：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    get(environmentId) {
      return load().credentials.find((credential) => credential.environmentId === environmentId) ?? null;
    },
    put(credential) {
      const shape = load();
      shape.credentials = shape.credentials.filter((item) => item.environmentId !== credential.environmentId);
      shape.credentials.push({ ...credential });
      shape.pending = shape.pending.filter((item) => item.environmentId !== credential.environmentId);
      save();
    },
    delete(environmentId) {
      const shape = load();
      const before = shape.credentials.length;
      shape.credentials = shape.credentials.filter((item) => item.environmentId !== environmentId);
      shape.pending = shape.pending.filter((item) => item.environmentId !== environmentId);
      if (shape.credentials.length !== before) save();
      return shape.credentials.length !== before;
    },
    list() {
      return load().credentials.map((credential) => credential.environmentId);
    },
    savePending(value) {
      const shape = load();
      shape.pending = shape.pending.filter((item) => item.environmentId !== value.environmentId);
      shape.pending.push({ ...value });
      save();
    },
    loadPending(environmentId) {
      return load().pending.find((item) => item.environmentId === environmentId) ?? null;
    },
    clearPending(environmentId) {
      const shape = load();
      const before = shape.pending.length;
      shape.pending = shape.pending.filter((item) => item.environmentId !== environmentId);
      if (shape.pending.length !== before) save();
    },
  };
}
