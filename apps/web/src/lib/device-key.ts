/**
 * 浏览器里的设备证明密钥（FR-RMT-07）。长效令牌绑定到一把 Ed25519 密钥：每次换票据都要用它对会话标识签名，
 * 所以光有令牌的人也连不上。私钥不可导出——页面里的脚本拿不到它的字节，只能请浏览器代为签名。
 *
 * 线格式与 @marina/remote-auth 的 proof.ts 相同（那边是 Node 的实现）：公钥是 base64url 的 32 字节原始密钥，
 * 被签名的内容是「marina-proof-v1、会话标识、随机数、签发时间」各占一行，签名是 base64url 的 64 字节。
 *
 * 用的是浏览器自带的 WebCrypto。它只在安全来源（https:// 与本机地址）下提供：明文 http:// 的局域网地址上用不了，
 * 这一点由 available() 如实报出来，界面照实说，不硬凑。
 *
 * 相对路径 import 一律带扩展名。
 */

export interface ProofClaims {
  sessionId: string;
  nonce: string;
  issuedAt: number;
}

export interface DeviceProofKey {
  /** 设备证明公钥：base64url 的 32 字节原始密钥。配对时交给服务端。 */
  readonly publicKey: string;
  /** 用私钥对一次挑战签名，返回 base64url 的 64 字节。 */
  sign(claims: ProofClaims): Promise<string>;
  /** 存进浏览器时用的形式：WebCrypto 下就是那个不可导出的私钥对象，原样放进 IndexedDB。 */
  readonly stored: unknown;
}

/** 用不了的原因。insecure_context 是这个地址不是安全来源；unsupported 是这个浏览器不会 Ed25519。 */
export type ProofSignerProblem = 'insecure_context' | 'unsupported';

export interface ProofSigner {
  readonly id: 'webcrypto';
  /** 现在能不能用；能用时返回 null。 */
  available(): Promise<ProofSignerProblem | null>;
  /** 新生成一对密钥。 */
  generate(): Promise<DeviceProofKey>;
  /** 从存下来的形式恢复出能签名的密钥；认不出来时返回 null（那就得重新配对）。 */
  restore(publicKey: string, stored: unknown): DeviceProofKey | null;
}

const CONTEXT = 'marina-proof-v1';
const ED25519 = 'Ed25519';
const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const NONCE_BYTES = 16;

function subtle(): SubtleCrypto | null {
  // 非安全来源下这个属性根本不存在；隐私设置里也可能被关掉。
  return typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle ? null : globalThis.crypto.subtle;
}

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 被签名的内容。三段都不含换行（会话标识与随机数是 base64url，签发时间是十进制数字），所以用换行分隔没有歧义。 */
export function proofMessage(claims: ProofClaims) {
  return new TextEncoder().encode(`${CONTEXT}\n${claims.sessionId}\n${claims.nonce}\n${claims.issuedAt}`);
}

/** 一次挑战用的随机数：16 个字节，base64url 之后 22 个字符。 */
export async function newNonce(): Promise<string> {
  return base64url(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

/** 是不是一把能用来签名的 Ed25519 私钥（从 IndexedDB 读回来的是同一种对象）。 */
function isSigningKey(value: unknown): value is CryptoKey {
  if (typeof CryptoKey === 'undefined' || !(value instanceof CryptoKey)) return false;
  const algorithm = (value as CryptoKey).algorithm as { name?: unknown };
  return (value as CryptoKey).type === 'private' && algorithm.name === ED25519 && (value as CryptoKey).usages.includes('sign');
}

async function signWith(key: CryptoKey, claims: ProofClaims): Promise<string> {
  const signature = new Uint8Array(await subtle()!.sign({ name: ED25519 }, key, proofMessage(claims)));
  if (signature.length !== SIGNATURE_BYTES) throw new Error('设备证明签名的长度不对');
  return base64url(signature);
}

export const webCryptoSigner: ProofSigner = {
  id: 'webcrypto',
  async available() {
    const api = subtle();
    // 明文 http:// 的地址不是安全来源，浏览器在那里不提供这套功能；这和浏览器新不新没关系。
    if (!api) return globalThis.isSecureContext === false ? 'insecure_context' : 'unsupported';
    try {
      await api.generateKey({ name: ED25519 }, false, ['sign', 'verify']);
    } catch {
      // 有 SubtleCrypto 不等于会 Ed25519（旧版本浏览器）：试一对，不行就是不行。
      return 'unsupported';
    }
    return null;
  },
  async generate() {
    const api = subtle();
    if (!api) throw new Error('这个环境没有 WebCrypto');
    const pair = (await api.generateKey({ name: ED25519 }, false, ['sign', 'verify'])) as CryptoKeyPair;
    // 公钥即使整对密钥标成不可导出也能导出：规范只限制私钥。
    const raw = new Uint8Array(await api.exportKey('raw', pair.publicKey));
    if (raw.length !== KEY_BYTES) throw new Error('设备证明公钥的长度不对');
    const privateKey = pair.privateKey;
    return { publicKey: base64url(raw), sign: (claims) => signWith(privateKey, claims), stored: privateKey };
  },
  restore(publicKey, stored) {
    if (!isSigningKey(stored)) return null;
    return { publicKey, sign: (claims) => signWith(stored, claims), stored };
  },
};
