/**
 * 线上的一帧（DP-2）。本机连接与远程连接收到的东西都先经这里，解析失败时给出对外的错误体。
 * 这里不认任何鉴权：谁能调什么，由 rpc.ts 的 dispatch 按连接逐方法判断。
 */

export interface RpcFrame {
  id: number;
  method: string;
  params: unknown;
}

/** 这一帧不合格。body 可以直接当 RPC 错误发回去。 */
export class FrameError extends Error {
  readonly body: { code: string; message: string };

  constructor(code: string, message: string) {
    super(message);
    this.body = { code, message };
  }
}

/** 解析一条请求。id 对不上或不是对象都算 invalid_request。 */
export function parseFrame(text: string): RpcFrame {
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    throw new FrameError('invalid_request', '不是合法的 JSON');
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new FrameError('invalid_request', '请求必须是一个对象');
  }
  const { id, method, params } = request as { id?: unknown; method?: unknown; params?: unknown };
  if (typeof id !== 'number' || !Number.isFinite(id)) throw new FrameError('invalid_request', '请求需要数字 id');
  if (typeof method !== 'string' || method.length === 0 || method.length > 128) {
    throw new FrameError('invalid_request', '请求需要字符串 method');
  }
  return { id, method, params };
}
