import { chmodSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { MAX_LINE_BYTES, encodeFrame, type HostFrame } from './protocol.ts';
import type { TerminalHost } from './host.ts';

/** 一个连接积压的待发数据超过这个量，就当对方已经不读了，断开它，免得拖垮宿主。 */
const MAX_WRITE_BACKLOG = 64 * 1024 * 1024;

export interface RunningHostServer {
  socketPath: string;
  close(): Promise<void>;
}

/**
 * 把宿主挂到 Unix 套接字上。同一时间一个路径上只能有一个宿主：
 * 已经有活着的宿主时抛错，而不是接管它名下的终端。
 */
export async function listenHost(options: { socketPath: string; host: TerminalHost }): Promise<RunningHostServer> {
  const { socketPath, host } = options;
  const server = createServer((socket) => serveConnection(host, socket));
  try {
    await listenOnce(server, socketPath);
  } catch (error) {
    // libuv 自己会清掉没人监听的旧套接字文件，所以走到这里说明确实有另一个宿主活着。
    if (isAddressInUse(error)) throw new Error(`另一个终端宿主已经在监听 ${socketPath}`);
    throw error;
  }
  // 新建套接字的权限受 umask 影响，显式收窄：只有本用户能连。
  if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (process.platform !== 'win32') rmSync(socketPath, { force: true });
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

function listenOnce(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error & { code?: string }) => reject(error);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EADDRINUSE';
}

/** 一条连接：按行切开，交给宿主；宿主的帧原样写回去。 */
function serveConnection(host: TerminalHost, socket: Socket): void {
  socket.setNoDelay(true);
  const link = host.connect({
    send: (frame: HostFrame) => {
      if (socket.destroyed) return;
      socket.write(encodeFrame(frame));
      if (socket.writableLength > MAX_WRITE_BACKLOG) socket.destroy();
    },
    close: () => socket.destroy(),
  });
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    let index = pending.indexOf(0x0a);
    while (index !== -1) {
      const line = pending.subarray(0, index).toString('utf8');
      pending = pending.subarray(index + 1);
      link.receive(line);
      index = pending.indexOf(0x0a);
    }
    // 迟迟不见换行的超长输入只可能是坏掉的对方。
    if (pending.length > MAX_LINE_BYTES) socket.destroy();
  });
  // 对端断开之类。随后一定有 close，在那里收尾。
  socket.on('error', () => {});
  socket.on('close', () => link.end());
}
