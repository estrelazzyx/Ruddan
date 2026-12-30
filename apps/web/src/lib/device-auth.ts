/**
 * 已配对设备的握手（FR-RMT-07、SEC-07、OPS-09）。
 *
 * 每次连接（包括重连）都走一遍：先确认对面还是配对时的那个环境，再校准两边的时钟，
 * 然后才用长效令牌加设备证明换一张一次性票据，交出去，以服务端的第二次 hello 为准。
 *
 * 这个浏览器没配对过时不会失败：连接照常建立，但标成“未配对”，界面去配对（FR-RMT-04）。
 *
 * 相对路径 import 一律带扩展名。
 */
import type { ServerHello } from '@marina/contracts';
import { PortError, type HandshakeContext } from '@marina/client-runtime';
import type { DeviceCredential } from './device-credential.ts';
import { newNonce, webCryptoSigner, type DeviceProofKey, type ProofSigner } from './device-key.ts';
import { assertSameEnvironment, FatalHandshakeError, isDeadLink, isLocalHello, openWithTicket, SESSION_OPEN_METHOD, type AuthenticateResult } from './handshake.ts';

/**
 * 两边时钟差超过这个就不连（FR-OPS-09）。设备证明只有一分钟有效：差得不多就按对方的时间写签发时间，
 * 差这么多说明有一边的钟明显不对，该先校准，而不是一直连不上。
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * 服务端没接受设备证明的几种回答。同一个原因重试多少次都一样（钟不准、密钥对不上），
 * 所以也按“重试没用”处理，让人看到原因。
 */
const PROOF_REJECTED_CODES: ReadonlySet<string> = new Set(['invalid_proof', 'proof_expired', 'proof_replayed']);

/** 现在有没有存下来的凭据。握手每次都会问一遍，所以是函数而不是值。 */
export type CredentialSource = () => Promise<DeviceCredential | null>;

export function deviceAuthenticate(credential: CredentialSource, signer: ProofSigner = webCryptoSigner): (context: HandshakeContext, first: ServerHello) => Promise<AuthenticateResult> {
  return async (context, first) => {
    // 本机端口不走握手：那条连接一连上就带着作用域（本机连接持有全部），用不着配对。
    if (isLocalHello(first)) return { hello: first, session: null };
    if (!first.implemented.includes(SESSION_OPEN_METHOD)) throw new FatalHandshakeError('protocol', '这个服务端不支持远程握手');
    const stored = await credential();
    // 这个浏览器没配对过：连接建着，但什么都做不了。
    if (stored === null) return { hello: first, session: null, unpaired: true };
    const key = signer.restore(stored.publicKey, stored.key);
    // 令牌还在、密钥却用不了（浏览器换了存储、记录存坏了）：光有令牌连不上，得重新配对。
    if (key === null) throw new FatalHandshakeError('key_unusable', '这台浏览器里的设备密钥已经不能用了，需要重新配对');
    return handshakeAsDevice(context, stored, key);
  };
}

async function handshakeAsDevice(context: HandshakeContext, credential: DeviceCredential, key: DeviceProofKey): Promise<AuthenticateResult> {
  // 令牌一个字节都不发给别的环境：地址背后是谁会变（FR-SEC-07）。
  const descriptor = await assertSameEnvironment(context, credential.environmentId);
  const offset = descriptor.now - Date.now();
  if (Math.abs(offset) > MAX_CLOCK_SKEW_MS) {
    throw new FatalHandshakeError('clock_skew', '这台设备与主机的时钟差得太多，请先把这台设备的时钟校准');
  }
  try {
    // 签发时间按对方的时钟写：两边差个几十秒也不至于一签出来就算过期。
    const claims = { sessionId: credential.sessionId, nonce: await newNonce(), issuedAt: Date.now() + offset };
    const signature = await key.sign(claims);
    // 会话标识只用来签名，不随请求发：服务端从令牌认出会话，再拿它的标识去验签。
    const grant = (await context.rpc.request('session.ticket', { token: credential.token, proof: { nonce: claims.nonce, issuedAt: claims.issuedAt, signature } }, 'read')) as { ticket?: unknown } | null;
    if (!grant || typeof grant.ticket !== 'string') throw new FatalHandshakeError('protocol', '服务端的回答不符合约定');
    const { hello, session } = await openWithTicket(context, grant.ticket);
    // 令牌对应的就该是存下来的那条会话。不是的话说明服务端那边的记录变了，不拿旧的身份继续。
    if (session.id !== credential.sessionId || session.kind !== 'device') {
      throw new FatalHandshakeError('protocol', '服务端给的不是配对时的那条会话');
    }
    return { hello, session };
  } catch (error) {
    if (isDeadLink(error)) throw new FatalHandshakeError(error.remoteCode, error.message);
    if (error instanceof PortError && error.code === 'remote' && error.remoteCode !== null && PROOF_REJECTED_CODES.has(error.remoteCode)) {
      throw new FatalHandshakeError('proof_rejected', error.message);
    }
    throw error;
  }
}
