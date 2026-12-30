/**
 * 把各处的错误归成一种：ConnectError。
 *
 * 两条规矩：
 * - message 里永远不含令牌、票据、配对码与私钥。服务端的错误信息按约定也不含（契约 RpcError），所以可以原样带过来；
 *   路由地址里按规矩没有秘密（route.ts 不收带凭据的地址），所以也可以写。
 * - permanent 说明重试有没有用：凭据被拒、地址连到了别的环境、版本对不上，重试多少次都一样，连接器据此停下，
 *   不去一遍遍打扰对方（对方还会按失败次数限速）。
 */
import { HelloError, PortError } from '@marina/client-runtime';
import { ConnectError, type ConnectErrorCode } from './types.ts';

/**
 * 服务端给出这些码，说明要重新配对：令牌没了、会话被吊销或过期、设备证明对不上。
 * 服务端把 invalid_token、session_revoked、session_expired 都换成了 unauthorized 再上线（apps/server/src/remote/policy.ts）。
 */
const REPAIR_CODES: ReadonlySet<string> = new Set([
  'unauthorized',
  'invalid_token',
  'session_revoked',
  'session_expired',
  'invalid_proof',
  'invalid_key',
  'not_found',
  'forbidden',
]);

/**
 * 设备证明过期或重放。多半是时钟在两次尝试之间跳了：下一轮重新校准就好，所以不算「要重新配对」。
 */
const PROOF_RETRY_CODES: ReadonlySet<string> = new Set(['proof_expired', 'proof_replayed']);

/** 配对码与认领凭据被拒的码。配对码是一次性的，被拒之后要用新的，重试同一个没有意义。 */
const PAIRING_CODES: ReadonlySet<string> = new Set([
  'invalid_code',
  'code_expired',
  'code_used',
  'too_many_attempts',
  'not_pending',
  'invalid_params',
]);

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 归类。fallbackCode 与 fallbackMessage 用在「说不清是哪一种」的时候（连接层的错误、超时、被对端断开）。
 */
export function toConnectError(error: unknown, fallbackCode: ConnectErrorCode, fallbackMessage?: string): ConnectError {
  if (error instanceof ConnectError) return error;
  if (error instanceof PortError) {
    if (error instanceof HelloError && error.reason === 'protocol_mismatch') {
      return new ConnectError('protocol_mismatch', error.message, true);
    }
    if (error.code === 'remote') {
      const remoteCode = error.remoteCode ?? 'unknown';
      if (remoteCode === 'transport_downgrade') {
        return new ConnectError('transport_downgrade', `${error.message}（这个设备是经 HTTPS 配对的，不走明文通道）`, true);
      }
      if (REPAIR_CODES.has(remoteCode)) return new ConnectError('session_rejected', `${error.message}；需要重新配对`, true);
      if (PAIRING_CODES.has(remoteCode)) return new ConnectError('pairing_rejected', error.message, true);
      if (PROOF_RETRY_CODES.has(remoteCode)) return new ConnectError('session_rejected', error.message);
      return new ConnectError(fallbackCode, error.message);
    }
    return new ConnectError(fallbackCode, fallbackMessage ?? error.message);
  }
  return new ConnectError(fallbackCode, fallbackMessage ?? messageOf(error));
}
