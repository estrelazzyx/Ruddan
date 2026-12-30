import type { ServerHello } from '@marina/contracts';
import type { WireTransport, CloseReason } from '@marina/client-runtime';

export type SocketFactory = (url: string) => WebSocket;

/** 在 open 之前就接收 hello，避免握手帧早于 RPC 监听器而丢失。 */
export function websocketWire(url: string, factory: SocketFactory) {
  const socket = factory(url);
  const frames = new Set<(frame: string) => void>();
  const closes = new Set<(reason: CloseReason) => void>();
  let helloResolve!: (hello: ServerHello) => void;
  let helloReject!: (error: Error) => void;
  const hello = new Promise<ServerHello>((resolve, reject) => { helloResolve = resolve; helloReject = reject; });
  void hello.catch(() => {});
  let opened = false;
  let openResolve!: () => void;
  let openReject!: (error: Error) => void;
  const opening = new Promise<void>((resolve, reject) => { openResolve = resolve; openReject = reject; });
  void opening.catch(() => {});
  const timeout = setTimeout(() => {
    const error = new Error('连接或握手超时');
    openReject(error); helloReject(error); socket.close();
  }, 8000);
  void hello.finally(() => clearTimeout(timeout)).catch(() => {});
  socket.addEventListener('open', () => { opened = true; openResolve(); });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    try {
      const frame = JSON.parse(event.data);
      if (frame?.method === 'hello') helloResolve(frame.params as ServerHello);
    } catch { /* RPC 层忽略损坏的帧。 */ }
    for (const handler of frames) handler(event.data);
  });
  socket.addEventListener('error', () => {
    const error = new Error('无法连接 Ruddan 服务端');
    if (!opened) openReject(error);
    helloReject(error);
  });
  socket.addEventListener('close', () => {
    opened = false;
    const error = new Error('连接已关闭');
    openReject(error); helloReject(error); clearTimeout(timeout);
    for (const handler of closes) handler({ code: 'disconnected', detail: error.message, remote: true });
  });
  const wire: WireTransport = {
    open: () => opening,
    close: () => { socket.close(); clearTimeout(timeout); },
    isOpen: () => opened && socket.readyState === 1,
    send: (frame) => { if (!opened) throw new Error('连接已关闭'); socket.send(frame); },
    onFrame: (handler) => { frames.add(handler); },
    onClose: (handler) => { closes.add(handler); },
  };
  return { wire, hello };
}
