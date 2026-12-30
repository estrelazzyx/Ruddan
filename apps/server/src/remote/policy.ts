/**
 * 远程连接的几条硬规矩（FR-RMT-06、07）。单独放一个只依赖类型的文件：方法层与远程网关都要用，
 * 两边各引用它，免得互相引用绕成环。
 */
import type { AuthError } from '@marina/remote-auth';

/** 握手限时。 */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/** 握手前单帧的上限：白名单里的方法参数都很短（配对码、令牌、签名）。 */
export const PRE_AUTH_FRAME_LIMIT = 16 * 1024;
/** 同时等待握手的连接上限。超出的立刻拒绝，不给人拿连接占着位置。 */
export const MAX_PENDING_HANDSHAKES = 32;

/**
 * 握手前能调的方法，只有这几样：读环境描述（连上先确认对方是不是预期的环境，FR-SEC-07）、
 * 兑换配对码、认领待审批的设备、用令牌换票据、交票据。其余一律要等握手通过。
 * 远程网关在解析参数之前就按它挡；dispatch 里再挡一次，防止别的入口漏掉。
 */
export const BOOTSTRAP_METHODS: ReadonlySet<string> = new Set([
  'env.describe',
  'env.pair.redeem',
  'env.pair.claim',
  'session.ticket',
  'session.open',
]);

/** 鉴权包的错误码换成线协议里对应的说法；没有对应的原样透出（invalid_code、too_many_attempts 这类）。 */
export function rpcCodeOfAuthError(error: AuthError): string {
  switch (error.code) {
    case 'forbidden':
      return 'permission_denied';
    case 'guest_restricted':
    case 'session_revoked':
    case 'session_expired':
    case 'invalid_token':
      return 'unauthorized';
    default:
      return error.code;
  }
}
