import { randomBytes } from 'node:crypto';
import { createTicketCodec } from './ticket-codec.ts';
import { proofVerifier } from './proof.ts';
import { secretHasher } from './secrets.ts';
import { createAuthService, type AuthService } from './service.ts';
import type { AuthStore } from './store.ts';
import { transportGuard } from './transport.ts';

/** 生成票据密钥（32 字节，base64url）。放进系统凭据库或权限收紧的文件，不要进日志。 */
export function generateTicketKey(): string {
  return randomBytes(32).toString('base64url');
}

/** 用 Node 内置的密码学实现组装鉴权服务。服务端只需要提供存储与票据密钥。 */
export function createNodeAuthService(options: {
  store: AuthStore;
  ticketKey: string | Uint8Array;
  now?: () => number;
}): AuthService {
  const now = options.now ?? Date.now;
  return createAuthService({
    store: options.store,
    secrets: secretHasher,
    proofs: proofVerifier,
    tickets: createTicketCodec({ key: options.ticketKey, now }),
    transport: transportGuard,
    randomBytes: (count) => new Uint8Array(randomBytes(count)),
    now,
  });
}
