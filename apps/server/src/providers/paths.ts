/** FR-INS-08。程序路径由环境所在的本机管理，按名称新建时解析，已有线程保留原来的命令。 */
import { isAbsolute } from 'node:path';
import { RpcError, type DiscoveryReport, type ProviderPath } from '@marina/contracts';
import type { Db } from '../db.ts';
import { isExecutableFile, resolveWithPaths, runDiscovery, type LazyShellPath } from '../discover.ts';
import { invalid, recordOf, textOf } from '../params.ts';
import type { Connection } from '../rpc.ts';
import { BinaryOverrides } from './overrides.ts';

function local(conn: Connection) {
  if (conn.transport || conn.sessionId !== undefined || conn.restrictToThread !== undefined) {
    throw new RpcError('permission_denied', '只能在本机管理智能体程序路径');
  }
}

function file(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 4096 || value.trim() !== value ||
    !isAbsolute(value) || !/^(?:\/(?!\/)|[a-zA-Z]:[\\/])/.test(value) ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[\\/]$/u.test(value)) invalid('请填写程序文件的绝对路径');
  return value;
}

export class ProviderPaths {
  private readonly db: Db;
  private readonly binaries: readonly string[];
  private readonly shell: LazyShellPath;
  private readonly store: BinaryOverrides;
  private inflight: Promise<DiscoveryReport> | undefined;

  constructor(db: Db, binaries: readonly string[], shell: LazyShellPath) {
    this.db = db;
    this.binaries = [...new Set(binaries)];
    this.shell = shell;
    this.store = new BinaryOverrides({ db });
  }

  private result(): { entries: ProviderPath[] } {
    const paths = this.store.asMap();
    return { entries: this.binaries.map(binary => {
      const path = paths.get(binary) ?? null;
      return { binary, path, valid: path === null ? null : isExecutableFile(path) };
    }) };
  }

  list(conn: Connection, value: unknown) {
    local(conn);
    if (Object.keys(recordOf(value)).length) invalid('程序路径列表不接受参数');
    return this.result();
  }

  set(conn: Connection, value: unknown) {
    local(conn);
    const params = recordOf(value);
    if (Object.keys(params).some(key => !['binary', 'path', 'expectedPath'].includes(key))) invalid('未知的程序路径参数');
    const binary = textOf(params, 'binary');
    if (!this.binaries.includes(binary) || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(binary)) invalid('未知程序');
    const path = file(params.path);
    const expected = file(params.expectedPath);
    // 保存时只检查文件，不启动程序。旧窗口提交的更改不能覆盖刚选择的文件。
    this.db.transaction(() => {
      if (this.store.get(binary) !== expected) throw new RpcError('conflict', '程序路径已更新，请重新读取');
      if (path === null) this.store.clear(binary);
      else {
        if (!isExecutableFile(path)) invalid('请选择可执行的程序文件');
        this.store.set(binary, path);
      }
    });
    this.inflight = undefined;
    return this.result();
  }

  async resolve(command: string[]) {
    const name = command[0];
    const shell = await this.shell.get();
    const override = name && this.binaries.includes(name) ? this.store.get(name) : null;
    if (override !== null) {
      return isExecutableFile(override) ? { command: [override, ...command.slice(1)], warning: null } : null;
    }
    return resolveWithPaths(command, { service: process.env.PATH, shell });
  }

  discover(): Promise<DiscoveryReport> {
    // 同一配置共用版本检查。配置变化后的请求不能复用旧回答或被旧请求清空。
    if (this.inflight) return this.inflight;
    const pending = this.shell.get()
      .then(path => runDiscovery(this.binaries, path, Date.now, this.store.asMap()))
      .finally(() => { if (this.inflight === pending) this.inflight = undefined; });
    this.inflight = pending;
    return pending;
  }
}
