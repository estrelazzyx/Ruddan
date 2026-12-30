/**
 * 访客链接的握手（FR-RMT-07、10）：用链接里的长效令牌换一张一次性票据，交出去，
 * 以服务端的第二次 hello 为准。令牌只放在请求帧里，不进地址，也不进日志。
 *
 * 共用的部分在 lib/handshake.ts；已配对的设备在 lib/device-auth.ts。
 * 相对路径 import 一律带扩展名。
 */
import type { ServerHello } from '@marina/contracts';
import type { HandshakeContext } from '@marina/client-runtime';
import { assertSameEnvironment, FatalHandshakeError, isDeadLink, isLocalHello, openWithTicket, type AuthenticateResult } from './handshake.ts';
import { SESSION_OPEN_METHOD } from '@marina/client-runtime';

export { DEAD_LINK_CODES, FatalHandshakeError, isDeadLink, type AuthenticateResult, type DeadLinkError } from './handshake.ts';

export interface GuestHandshakeOptions {
  /** 这个标签页上次连过的环境。有它就先核对还是不是同一个，才发令牌（FR-SEC-07）。 */
  expectedEnvironment?: string | null;
  /** 握手成功之后调一次，参数是对面自报的环境标识。 */
  rememberEnvironment?: (environmentId: string) => void;
}

/**
 * 给真实传输用的握手钩子（见 lib/live-transport.ts 的 authenticate）。first 是还没鉴权的那一次 hello。
 * 每次重连都会重新换一张票据，因为票据只有 60 秒、只能用一次。
 */
export function guestAuthenticate(token: string, options: GuestHandshakeOptions = {}): (context: HandshakeContext, first: ServerHello) => Promise<AuthenticateResult> {
  return async (context, first) => {
    // 本机端口不走握手：那条连接一连上就带着作用域（本机连接持有全部），访客链接在这里没有意义，按平常的页面工作。
    // 方法表里有没有 session.open 说明不了这一点——同一个服务端的本机端口也实现了它，只是不用。
    if (isLocalHello(first)) return { hello: first, session: null };
    if (!first.implemented.includes(SESSION_OPEN_METHOD)) throw new FatalHandshakeError('protocol', '这个服务端不支持远程握手');
    // 链接第一次打开时没有“预期的环境”可比，信任的是链接本身；之后同一个标签页再连，先确认对面没换人。
    if (options.expectedEnvironment) await assertSameEnvironment(context, options.expectedEnvironment);
    try {
      const grant = (await context.rpc.request('session.ticket', { token }, 'read')) as { ticket?: unknown } | null;
      if (!grant || typeof grant.ticket !== 'string') throw new FatalHandshakeError('protocol', '服务端的回答不符合约定');
      const { hello, session } = await openWithTicket(context, grant.ticket);
      options.rememberEnvironment?.(hello.environmentId);
      return { hello, session };
    } catch (error) {
      if (isDeadLink(error)) throw new FatalHandshakeError(error.remoteCode, error.message);
      throw error;
    }
  };
}
