import type { PortNotification, PortStatus, RpcPort } from './types.ts';

/** 方法表：方法名到「参数、结果」。契约 v1 落盘后直接用它的类型。 */
export type MethodTable = Record<string, { params: unknown; result: unknown }>;

/**
 * 按方法名调用、按订阅收事件的传输接口。
 * 与 Web 界面 `apps/web/src/lib/transport.ts` 里的 `Transport` 形状一致，界面的内存打桩可以原样换成它。
 */
export interface TransportLike<T extends MethodTable> {
  call<M extends keyof T & string>(method: M, params: T[M]['params']): Promise<T[M]['result']>;
  subscribe(listener: (event: PortNotification) => void): () => void;
}

/** 把 RpcPort 包成上面这种传输接口。 */
export function asTransport<T extends MethodTable>(port: RpcPort): TransportLike<T> {
  return {
    call: <M extends keyof T & string>(method: M, params: T[M]['params']) =>
      port.call(method, params) as Promise<T[M]['result']>,
    subscribe: (listener) => port.onEvent(listener),
  };
}

/** 界面用的连接状态。和 Web 的 ConnectionState 同名同值。 */
export type LinkState = 'online' | 'offline' | 'reconnecting';

export function mapPortStatus(status: PortStatus): LinkState {
  if (status === 'connected') return 'online';
  if (status === 'reconnecting') return 'reconnecting';
  return 'offline';
}
