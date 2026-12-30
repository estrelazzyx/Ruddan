/**
 * 环境核实：连到某个地址之后，先确认对方是预期的环境，再发送任何凭据（FR-SEC-07）。
 *
 * 依据是任何人都能读的 env.describe（EnvDescriptor）：不带凭据，也不暴露本机路径。
 * 三件事在这里定下来：
 * - **是不是预期的环境**。配对之后每个环境有固定的标识，地址只是到达方式；地址换了主人（DHCP 重新分配、
 *   域名过期）时，令牌不能跟着送过去。第一次配对时还没有预期，这时只核形状与版本。
 * - **线协议版本对不对**。对不上就重试也没有用，要升级。
 * - **两端时钟差多少**。设备证明的有效期只有 60 秒，差得太多证明一定被拒。差得不多就按对方的时间写
 *   （调用方用 skewMs 校准）；差得多说明有机器时钟坏了，停下来让人先修（FR-OPS-09 把时钟偏差列为一类失败原因）。
 */
import { PROTOCOL_VERSION, type EnvDescriptor } from '@marina/contracts';
import type { ConnectErrorCode } from './types.ts';

export type VerifyProblem = 'malformed' | 'wrong_environment' | 'hello_mismatch' | 'protocol_mismatch' | 'clock_skew';

export type Verification =
  | { ok: true; descriptor: EnvDescriptor; skewMs: number }
  | { ok: false; problem: VerifyProblem; message: string; fix: string; skewMs: number | null };

export interface VerifyOptions {
  /** 预期的环境标识。第一次配对时还没有，可以不给。 */
  expectedEnvironmentId?: string | null;
  /** hello 里自报的环境标识。给了就和 env.describe 的对一下。 */
  helloEnvironmentId?: string | null;
  now?: () => number;
  /** 时钟差超过它算问题。默认 5 分钟。 */
  maxSkewMs?: number;
}

/** 设备证明的有效期是 60 秒（remote-auth 的 DEFAULT_PROOF_TTL_MS）；超过这个量级就不再当「校准一下就行」。 */
export const DEFAULT_MAX_SKEW_MS = 5 * 60_000;

/** 核对不过的原因，换成 ConnectErrorCode 里的说法。两种不同名的：形状不对叫 bad_descriptor，hello 与描述对不上按「不是预期的环境」算。 */
export function codeOfProblem(problem: VerifyProblem): ConnectErrorCode {
  switch (problem) {
    case 'malformed':
      return 'bad_descriptor';
    case 'hello_mismatch':
    case 'wrong_environment':
      return 'wrong_environment';
    case 'protocol_mismatch':
      return 'protocol_mismatch';
    case 'clock_skew':
      return 'clock_skew';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只认契约里的字段；形状不对返回 null。 */
export function asDescriptor(value: unknown): EnvDescriptor | null {
  if (!isRecord(value)) return null;
  const { environmentId, name, version, protocol, now } = value;
  if (typeof environmentId !== 'string' || environmentId === '') return null;
  if (typeof protocol !== 'number' || !Number.isInteger(protocol) || protocol < 1) return null;
  if (typeof now !== 'number' || !Number.isFinite(now)) return null;
  return {
    environmentId,
    name: typeof name === 'string' ? name : '',
    version: typeof version === 'string' ? version : '',
    protocol,
    now,
  };
}

function minutes(ms: number): string {
  const total = Math.round(ms / 60_000);
  if (total === 0) return '不到 1 分钟';
  return `${total} 分钟`;
}

/**
 * 核对对方自报的环境描述。ok 时给出 skewMs（对方时间减本机时间），调用方按它校准设备证明的签发时间。
 * 不 ok 时绝不发送凭据：message 说出了什么事，fix 说该怎么办。
 */
export function verifyDescriptor(value: unknown, options: VerifyOptions = {}): Verification {
  const now = options.now ?? Date.now;
  const maxSkewMs = options.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
  const descriptor = asDescriptor(value);
  if (descriptor === null) {
    return {
      ok: false,
      problem: 'malformed',
      message: '对方没有按 Ruddan 的约定回答 env.describe',
      fix: '确认地址与端口指向 Ruddan 的远程网关（默认 47101），而不是网页或别的服务',
      skewMs: null,
    };
  }
  if (descriptor.protocol !== PROTOCOL_VERSION) {
    return {
      ok: false,
      problem: 'protocol_mismatch',
      message: `对方的线协议是第 ${descriptor.protocol} 版，这里是第 ${PROTOCOL_VERSION} 版`,
      fix: '请把两端升到同一版本',
      skewMs: null,
    };
  }
  if (options.expectedEnvironmentId !== undefined && options.expectedEnvironmentId !== null) {
    if (descriptor.environmentId !== options.expectedEnvironmentId) {
      return {
        ok: false,
        problem: 'wrong_environment',
        message: `这个地址后面不是预期的环境（要连 ${options.expectedEnvironmentId}，对方是 ${descriptor.environmentId}${descriptor.name === '' ? '' : `「${descriptor.name}」`}）`,
        fix: '路由可能写错了，或者这个地址被别的机器占了。改掉或删掉这条路由；确认对方无误后可以重新配对',
        skewMs: null,
      };
    }
  }
  if (options.helloEnvironmentId !== undefined && options.helloEnvironmentId !== null) {
    if (options.helloEnvironmentId !== descriptor.environmentId) {
      return {
        ok: false,
        problem: 'hello_mismatch',
        message: '对方自报的身份前后不一致（hello 与 env.describe 说的不是同一个环境）',
        fix: '不要连它。确认地址指向的是 Ruddan 本身，而不是会改写内容的代理',
        skewMs: null,
      };
    }
  }
  const skewMs = descriptor.now - now();
  if (!Number.isFinite(skewMs) || Math.abs(skewMs) > maxSkewMs) {
    const ahead = skewMs > 0 ? '快' : '慢';
    return {
      ok: false,
      problem: 'clock_skew',
      message: `对方的时钟比本机${ahead}了 ${minutes(Math.abs(skewMs))}（上限 ${minutes(maxSkewMs)}）`,
      fix: '请打开这台设备与对方机器上系统的自动对时，或者校正时钟，再试',
      skewMs,
    };
  }
  return { ok: true, descriptor, skewMs };
}
